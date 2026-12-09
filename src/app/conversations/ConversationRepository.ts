import { asError } from '@/utils/error';
import { equalPlainData, trimmedString } from '@/utils/plainData';

import type { ProviderSessionSnapshot } from '../../core/execution';
import {
  assertLinkedContentPath,
  normalizeLinkedContentPath,
} from '../../core/path/LinkedContentPath';
import { normalizeProviderModelSelection } from '../../core/providers/conversationModel';
import { createProviderHistoryPathContext } from '../../core/providers/historyPathContext';
import type {
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryResult,
} from '../../core/providers/types';
import {
  DEFAULT_CHAT_PROVIDER_ID,
  type ProviderId,
} from '../../core/providers/types';
import {
  type ChatMessage,
  type Conversation,
  type ConversationMeta,
  type ConversationMetadataSnapshot,
  type ConversationMutablePatch,
  type ConversationOrigin,
  type ConversationPlacement,
  type ConversationSegment,
  type ConversationSummary,
  type ProjectReader,
  type RoleReader,
  type SessionMetadata,
} from '../../core/types';
import { rewriteVaultPathAfterRename } from '../../utils/path';
import type { ConversationPersistence } from '../storage/ConversationPersistenceStore';
import type {
  SessionMetadataAuthority,
  SessionMetadataReadResult,
} from '../storage/SessionStorage';
import {
  ConversationExecutionBindings,
  type ExecutionBindingState,
} from './ConversationExecutionBindings';
import {
  cloneModelRecoverySource,
  ConversationModelRecovery,
} from './ConversationModelRecovery';
import type {
  ConversationProviderCatalog,
  ConversationProviderSettings,
  ConversationRecordFence,
} from './ConversationRecordFence';

export interface ConversationRepositoryDeps {
  ensureProviderWorkspace?: (providerId: ProviderId) => Promise<void>;
  getSettings: () => Record<string, unknown>;
  getVaultPath: () => string | null;
  onConversationDeleted: (conversationId: string) => Promise<void>;
  persistence: ConversationPersistence;
  providers: ConversationProviderCatalog;
  providerSettings: ConversationProviderSettings;
  /** Membership writes accept only existing, unarchived projects. Without it no project is live. */
  projects?: Pick<ProjectReader, 'get'>;
  /** Role assignments accept only existing, unarchived roles. Without it no role is live. */
  roles?: Pick<RoleReader, 'get'>;
}

interface ConversationDeletionState {
  readonly conversation: Conversation;
  readonly generation: number;
  readonly executionBinding: ExecutionBindingState | null;
}

/**
 * A conversation deleted in this session: `removing` until its metadata removal commits (rollback
 * forgets it), then `removed`. The retained projection is dropped when the record set is replaced.
 */
type ConversationDeletion =
  | { readonly phase: 'removing'; state: ConversationDeletionState | null }
  | { readonly phase: 'removed' };

interface LinkedContentPathRename {
  oldPath: string;
  newPath: string;
  includeDescendants: boolean;
}

const IMMUTABLE_CONVERSATION_PATCH_FIELDS = [
  'id',
  'providerId',
  'createdAt',
  'linkedContentPath',
  'projectId',
  'roleId',
  'origin',
  'segments',
] as const;

/** Mutable fields plus repository-owned membership, which only dedicated methods write. */
type ConversationMetadataPatch = ConversationMutablePatch & {
  projectId?: string;
  roleId?: string;
  segments?: readonly ConversationSegment[];
};

type MutableLinkedContentConversation = Omit<
  Conversation,
  'linkedContentPath'
> & {
  linkedContentPath?: string;
};

type PendingBindingCheck = {
  phase: 'checking';
  generation: number;
  promise: Promise<Conversation | null>;
  /** Whether a check is kept once this one settles: one kept before it, or by an owner that joined it. */
  keep: boolean;
};
type BindingCheck = PendingBindingCheck | { phase: 'reconciled'; generation: number };

export class ConversationRepository {
  private conversations: Conversation[] = [];
  private readonly recordsById = new Map<string, Conversation>();
  /**
   * Binding checks by conversation, each valid only under the record generation it was made in, so a binding change
   * invalidates it. `checking` is in flight and history loads wait for it; `reconciled` is a kept check, so the
   * binding is not checked again. A check is kept only by callers that own it, a session load or a binding reader;
   * an in-flight check remembers whether one was kept before it. History is independent: the record keeps no
   * session's transcript.
   */
  private bindingChecks = new Map<string, BindingCheck>();
  /**
   * History no session has saved yet, such as a new fork's; providers read it as their input history. It is the
   * only history the repository holds, never on the record: the session's first save or deletion drops it, and
   * releasing a session keeps it.
   */
  private readonly historySeeds = new Map<string, ChatMessage[]>();
  /** In-flight history reads by the record generation they started under; later callers join only a current one. */
  private readonly historyLoads = new Map<string, {
    generation: number;
    promise: Promise<{ record: Conversation; messages: ChatMessage[] } | null>;
  }>();
  private conversationGenerations = new Map<string, number>();
  private readonly deletedConversations = new Map<string, ConversationDeletion>();
  /** A repeated delete joins the one in flight instead of retrying cleanup before durable removal. */
  private readonly deletions = new Map<string, Promise<void>>();
  private readonly deletionCleanups = new Map<string, Promise<void>>();
  private readonly persistenceQueues = new Map<string, Promise<void>>();
  private readonly linkedContentPathRenames: LinkedContentPathRename[] = [];
  private readonly pendingLinkedContentPathCorrectionIds = new Set<string>();
  private readonly metadataTargets = new Map<string, SessionMetadataAuthority>();
  private readonly persistence: ConversationPersistence;
  private readonly snapshots = new WeakMap<ConversationMetadataSnapshot, { record: Conversation; generation: number }>();
  private readonly modelRecovery: ConversationModelRecovery;
  private readonly executionBindings: ConversationExecutionBindings;

  constructor(private readonly deps: ConversationRepositoryDeps) {
    this.persistence = deps.persistence;
    const fence: ConversationRecordFence = {
      getRecord: id => this.#getRecord(id),
      getGeneration: id => this.#getConversationGeneration(id),
      isCurrent: (conversation, generation) => this.#isConversationCurrent(conversation, generation),
      isRetained: conversation => this.#isConversationRetained(conversation),
      canWrite: conversation => this.#canWriteConversation(conversation),
      canAdopt: id => (
        !this.#getRecord(id)
        && !this.deletedConversations.has(id)
      ),
      enqueuePersistence: (id, operation) => this.#enqueuePersistence(id, operation),
      writeMetadata: conversation => this.#writeMetadata(conversation),
      getSettings: () => this.deps.getSettings(),
      getVaultPath: () => this.deps.getVaultPath(),
      getHistoryPathContext: (providerId, vaultPath) => this.#getHistoryPathContext(providerId, vaultPath),
    };
    this.modelRecovery = new ConversationModelRecovery(fence, deps.providers);
    this.executionBindings = new ConversationExecutionBindings({
      fence,
      isTransientDeletionBinding: (conversationId, binding) => (
        this.#deletionState(conversationId)?.executionBinding === binding
      ),
      discardModelRecovery: (conversation) => {
        if (conversation.modelRecoverySource || this.modelRecovery.hasPendingRecovery(conversation.id)) {
          conversation.modelRecoverySource = undefined;
          this.#invalidateConversation(conversation.id);
        }
      },
    });
  }

  replaceAll(conversations: Conversation[]): void {
    conversations = structuredClone(conversations);
    for (const conversation of this.conversations) {
      this.#invalidateConversation(conversation.id);
    }
    for (const conversation of conversations) {
      this.#applyLinkedContentPathRenamesToHydratedConversation(conversation);
    }
    this.conversations = conversations.filter(
      ({ id }) => !this.deletedConversations.has(id),
    );
    this.recordsById.clear();
    for (const record of this.conversations) this.recordsById.set(record.id, record);
    this.metadataTargets.clear();
    for (const conversation of this.conversations) {
      this.metadataTargets.set(conversation.id, 'device');
    }
    for (const conversation of this.conversations) {
      this.#normalizeLinkedContentPath(conversation);
    }
    this.bindingChecks.clear();
    this.historySeeds.clear();
    for (const conversation of this.conversations) this.#adoptSeed(conversation);
    this.modelRecovery.clear();
    this.executionBindings.clear();
    for (const deletion of this.deletedConversations.values()) {
      if (deletion.phase === 'removing') deletion.state = null;
    }
  }

  async adoptMetadataConversations(
    entries: ReadonlyArray<{
      conversation: Conversation;
      needsMigration: SessionMetadataReadResult['needsMigration'];
      source: SessionMetadataReadResult['source'];
    }>,
  ): Promise<void> {
    entries = structuredClone(entries);
    for (const { conversation, source } of entries) {
      if (!this.metadataTargets.has(conversation.id)) {
        this.metadataTargets.set(conversation.id, source);
      }
    }
    const linkedContentPathCorrectedIds = new Set<string>();
    for (const { conversation } of entries) {
      const current = this.#getRecord(conversation.id);
      if (this.pendingLinkedContentPathCorrectionIds.has(conversation.id)) {
        linkedContentPathCorrectedIds.add(conversation.id);
      } else if (
        !current
        && this.#applyLinkedContentPathRenamesToHydratedConversation(conversation)
      ) {
        linkedContentPathCorrectedIds.add(conversation.id);
      }
    }
    const registeredProviderIds = new Set(this.deps.providers.getRegisteredProviderIds());
    for (const { conversation } of entries) {
      if (
        !this.#getRecord(conversation.id)
        && registeredProviderIds.has(conversation.providerId)
      ) {
        await this.modelRecovery.reconcileIncoming(conversation);
      }
    }
    const added = this.mergeMetadataConversations(
      entries.map(({ conversation }) => conversation),
      null,
    );
    const addedIds = new Set(added.map(({ id }) => id));
    const providerIds = new Set(entries
      .map(({ conversation }) => conversation.providerId)
      .filter(providerId => registeredProviderIds.has(providerId)));
    for (const providerId of providerIds) {
      await this.reconcileSelectedModels(providerId);
    }
    const migrations = entries
      .filter(
        ({ conversation, needsMigration }) =>
          (
            needsMigration
            && (addedIds.has(conversation.id) || !!this.#getRecord(conversation.id))
          )
          || linkedContentPathCorrectedIds.has(conversation.id),
      )
      .map(({ conversation }) => this.#enqueuePersistence(
        conversation.id,
        async () => {
          const current = this.#getRecord(conversation.id);
          if (!current || !this.#canWriteConversation(current)) return;
          await this.#writeMetadata(current);
          this.pendingLinkedContentPathCorrectionIds.delete(current.id);
        },
      ));
    await Promise.all(migrations);
  }

  mergeMetadataConversations(
    conversations: Conversation[],
    metadataTarget: SessionMetadataAuthority | ReadonlyMap<string, SessionMetadataAuthority> | null = 'device',
  ): Conversation[] {
    // Only conversations without a record can be adopted; clone just those.
    const incoming = conversations
      .filter(({ id }) => !this.recordsById.has(id))
      .map(conversation => structuredClone(conversation));
    for (const conversation of incoming) {
      if (this.#applyLinkedContentPathRenamesToHydratedConversation(conversation)) {
        this.pendingLinkedContentPathCorrectionIds.add(conversation.id);
      }
    }
    const addedIds = new Set<string>();
    const added = incoming.filter(({ id }) => {
      if (addedIds.has(id) || this.deletedConversations.has(id)) {
        return false;
      }
      addedIds.add(id);
      return true;
    });
    if (added.length === 0) return [];

    for (const conversation of added) {
      const target = typeof metadataTarget === 'string'
        ? metadataTarget
        : metadataTarget?.get(conversation.id);
      if (target) this.metadataTargets.set(conversation.id, target);
    }

    this.conversations.push(...added);
    for (const record of added) this.recordsById.set(record.id, record);
    this.conversations.sort(
      (left, right) =>
        right.lastActivityAt - left.lastActivityAt,
    );
    for (const conversation of added) {
      this.#normalizeLinkedContentPath(conversation);
      this.#adoptSeed(conversation);
    }
    return added.map(record => this.#snapshot(record));
  }

  /**
   * Drops untouched shells still read from unscoped metadata so adoption can publish the device record found for them;
   * a record the repository already targets at its device keeps its content.
   */
  discardSupersededUnscopedShells(
    shells: readonly ConversationMetadataSnapshot[],
  ): void {
    this.discardUnresolvedMetadataShells(
      shells.filter(({ id }) => this.#isLegacyMetadataTarget(id)),
    );
  }

  discardUnresolvedMetadataShells(
    shells: readonly ConversationMetadataSnapshot[],
  ): void {
    for (const snapshot of shells) {
      const shell = this.#resolveSnapshot(snapshot);
      const ownership = this.snapshots.get(snapshot);
      if (!shell || (ownership && ownership.generation !== this.#getConversationGeneration(shell.id))) continue;

      const index = this.conversations.indexOf(shell);
      if (index === -1) continue;
      this.conversations.splice(index, 1);
      this.recordsById.delete(shell.id);
      this.bindingChecks.delete(shell.id);
      this.historySeeds.delete(shell.id);
      this.historyLoads.delete(shell.id);
      this.executionBindings.delete(shell.id);
      this.metadataTargets.delete(shell.id);
      this.#invalidateConversation(shell.id);
    }
  }

  async create(options?: {
    providerId?: ProviderId;
    sessionId?: string;
    selectedModel?: string;
    linkedContentPath?: string;
    projectId?: string;
    roleId?: string;
    origin?: ConversationOrigin;
  }): Promise<Conversation> {
    const settings = this.deps.getSettings();
    const providerId = options?.providerId ?? DEFAULT_CHAT_PROVIDER_ID;
    const sessionId = options?.sessionId;
    const id = sessionId ?? this.generateId();
    if (this.deletedConversations.has(id)) {
      throw new Error(`Conversation was deleted in this session: ${id}`);
    }
    const providerSettings =
      this.deps.providerSettings.getProviderSettingsSnapshot(
        settings,
        providerId,
      );
    const selectedModel = normalizeProviderModelSelection(
      providerId,
      settings,
      options?.selectedModel ?? providerSettings.model,
    ) ?? undefined;
    const conversation: Conversation = {
      id,
      providerId,
      title: this.#generateDefaultTitle(),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: sessionId ?? null,
      selectedModel,
      messages: [],
      linkedContentPath: options?.linkedContentPath === undefined
        ? undefined
        : assertLinkedContentPath(options.linkedContentPath),
      ...(options?.projectId !== undefined && this.#isLiveProject(options.projectId)
        ? { projectId: options.projectId }
        : {}),
      ...(options?.roleId !== undefined && this.#isLiveRole(options.roleId)
        ? { roleId: options.roleId }
        : {}),
      ...(options?.origin ? { origin: { kind: options.origin.kind, conversationId: options.origin.conversationId } } : {}),
    };

    this.metadataTargets.set(conversation.id, 'device');
    this.conversations.unshift(conversation);
    this.recordsById.set(conversation.id, conversation);
    this.#normalizeLinkedContentPath(conversation);
    if (!sessionId) {
      this.#keepReconciled(conversation.id);
    }
    try {
      await this.save(conversation);
    } catch (error) {
      this.discardUnresolvedMetadataShells([conversation]);
      throw error;
    }
    return this.#snapshot(conversation);
  }

  async assignToCurrentDevice(id: string): Promise<boolean> {
    const conversation = this.#getRecord(id);
    if (!conversation) return false;

    return this.#enqueuePersistence(id, async () => {
      if (!this.#canWriteConversation(conversation)) return false;
      const source = this.#requireMetadataTarget(id);
      if (source === 'device') return false;

      await this.#writeMetadata(conversation);
      await this.persistence.assignMetadataToDevice(id);
      this.metadataTargets.set(id, 'device');
      return true;
    });
  }

  delete(id: string): Promise<void> {
    const inFlight = this.deletions.get(id);
    if (inFlight) return inFlight;
    const deletion = this.#delete(id).finally(() => this.deletions.delete(id));
    this.deletions.set(id, deletion);
    return deletion;
  }

  async #delete(id: string): Promise<void> {
    const index = this.conversations.findIndex(
      (conversation) => conversation.id === id,
    );
    if (index === -1) {
      if (this.deletedConversations.has(id)) {
        await this.#retryDeletedConversationCleanup(id);
      }
      return;
    }

    const conversation = this.conversations[index];
    const check = this.bindingChecks.get(id);
    const pendingHydration = [check?.phase === 'checking' ? check.promise : undefined, this.historyLoads.get(id)?.promise]
      .filter(load => load !== undefined);
    const wasReconciled = this.#isReconciled(id);
    const deletionState: ConversationDeletionState = {
      conversation,
      generation: this.#getConversationGeneration(id),
      executionBinding: this.executionBindings.get(id),
    };
    this.deletedConversations.set(id, { phase: 'removing', state: deletionState });
    this.conversations.splice(index, 1);
    this.recordsById.delete(id);
    this.bindingChecks.delete(id);
    this.historyLoads.delete(id);
    this.#invalidateConversation(id);

    if (pendingHydration.length > 0) await Promise.allSettled(pendingHydration);

    let metadataRemoved = false;
    try {
      await this.#enqueuePersistence(id, async () => {
        const target = this.#requireMetadataTarget(id);
        await (target === 'device'
          ? this.persistence.deleteCurrentMetadata(id)
          : this.persistence.deleteCurrentMetadata(id, target));
        metadataRemoved = true;
        this.deletedConversations.set(id, { phase: 'removed' });
        this.historySeeds.delete(id);
        this.executionBindings.delete(id);
      });
    } catch (error) {
      if (!metadataRemoved) {
        this.deletedConversations.delete(id);
        this.conversations.splice(
          Math.min(index, this.conversations.length),
          0,
          conversation,
        );
        this.recordsById.set(id, conversation);
        this.#invalidateConversation(id);
        if (wasReconciled) this.#keepReconciled(id);
        await this.executionBindings.replayAfterDeletionRollback(
          id,
          deletionState.executionBinding,
          deletionState.conversation,
        );
      }
      throw error;
    }
    await this.#finalizeDeletedConversation(id);
  }

  async #retryDeletedConversationCleanup(id: string): Promise<void> {
    if (!this.deletedConversations.has(id)) {
      return;
    }
    this.deletedConversations.set(id, { phase: 'removed' });
    await this.#finalizeDeletedConversation(id);
  }

  async rename(id: string, title: string): Promise<void> {
    await this.#mutateMetadata(id, () => ({
      title: title.trim() || this.#generateDefaultTitle(),
    }));
  }

  /** Commits the generated title and status without overwriting a manual rename. */
  async completeTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void> {
    await this.#mutateMetadata(id, conversation => {
      if (conversation.title !== expectedTitle) return { titleGenerationStatus: undefined };
      return title === null
        ? { titleGenerationStatus: 'failed' }
        : {
          title: title.trim() || this.#generateDefaultTitle(),
          titleGenerationStatus: 'success',
        };
    });
  }

  /** Resolves true when the update changed the conversation's `list()` projection. */
  /**
   * `messages` are a session's transcript: they only derive provider state and are neither copied nor kept.
   * `retainHistory` keeps them instead as the seed history of a conversation no session has saved, such as a new
   * fork, until its session's first save.
   */
  async update(id: string, updates: ConversationMutablePatch, options: { retainHistory?: boolean } = {}): Promise<boolean> {
    const attemptedImmutableFields = IMMUTABLE_CONVERSATION_PATCH_FIELDS.filter(
      field => Object.prototype.hasOwnProperty.call(updates, field),
    );
    if (attemptedImmutableFields.length > 0) {
      throw new Error(
        `Conversation update cannot change immutable fields: ${attemptedImmutableFields.join(', ')}`,
      );
    }
    const conversation = this.#getRecord(id);
    if (!conversation) return false;
    const { messages: transcript, ...fields } = updates;
    const safeUpdates: ConversationMutablePatch = structuredClone(fields);
    // Carries the seed change to the commit. A session's save drops any seed: from then on the session owns the
    // transcript.
    if (transcript) safeUpdates.messages = options.retainHistory ? structuredClone(transcript) : [];
    if ('selectedModel' in safeUpdates) {
      const selectedModel = normalizeProviderModelSelection(
        conversation.providerId,
        this.deps.getSettings(),
        safeUpdates.selectedModel,
      );
      if (selectedModel) {
        safeUpdates.selectedModel = selectedModel;
        // Explicit intent supersedes pending automatic model recovery immediately.
        this.modelRecovery.markSelectedModelMutation(conversation);
      } else {
        delete safeUpdates.selectedModel;
      }
    }
    if ('sessionId' in safeUpdates || 'providerState' in safeUpdates || 'resumeAtMessageId' in safeUpdates) {
      // Fence native reads, and the binding check, as soon as a replacement binding is accepted.
      this.#invalidateConversation(id);
    }
    // Read at the serialized write, so a mutation queued ahead of this one is not mistaken for this change.
    let listed: ConversationMeta | null = null;
    await this.#mutateMetadata(id, (current) => {
      listed = this.#toMeta(current);
      return safeUpdates;
    }, transcript);
    return listed !== null && !equalPlainData(listed, this.#toMeta(conversation));
  }

  /** Resolves true when the archive state changed. */
  async setArchived(id: string, isArchived: boolean): Promise<boolean> {
    let archiveChanged = false;
    await this.#mutateMetadata(id, (conversation) => {
      if (conversation.isArchived === isArchived && (!isArchived || conversation.isPinned === false)) {
        return null;
      }
      archiveChanged = !!conversation.isArchived !== isArchived;
      return { isArchived, ...(isArchived ? { isPinned: false } : {}) };
    });
    return archiveChanged;
  }

  /** Archives only when `shouldArchive` still holds at the serialized write; returns whether it archived. */
  async archiveIf(
    id: string,
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
  ): Promise<boolean> {
    let didArchive = false;
    await this.#mutateMetadata(id, (conversation) => {
      if (conversation.isArchived || !shouldArchive(conversation)) return null;
      didArchive = true;
      return { isArchived: true, isPinned: false };
    });
    return didArchive;
  }

  /**
   * Joins, moves, or leaves a project and pins or unpins in one write; omitted fields stay. The project is checked
   * at the serialized write, and pinning an archived conversation is ignored.
   */
  async setPlacement(id: string, placement: ConversationPlacement): Promise<void> {
    const { projectId, isPinned } = placement;
    await this.#mutateMetadata(id, (conversation) => {
      if (typeof projectId === 'string' && !this.#isLiveProject(projectId)) {
        throw new Error(`Unknown project: ${projectId}`);
      }
      const patch: ConversationMetadataPatch = {};
      const nextProjectId = projectId ?? undefined;
      if (projectId !== undefined && conversation.projectId !== nextProjectId) patch.projectId = nextProjectId;
      if (
        isPinned !== undefined
        && conversation.isPinned !== isPinned
        && !(isPinned && conversation.isArchived)
      ) {
        patch.isPinned = isPinned;
      }
      return Object.keys(patch).length > 0 ? patch : null;
    });
  }

  /** Sets or clears a conversation's role assignment at the serialized write. */
  async setRole(id: string, roleId: string | null): Promise<void> {
    await this.#mutateMetadata(id, (conversation) => {
      if (typeof roleId === 'string' && !this.#isLiveRole(roleId)) {
        throw new Error(`Unknown role: ${roleId}`);
      }
      const nextRoleId = roleId ?? undefined;
      if (conversation.roleId === nextRoleId) return null;
      return { roleId: nextRoleId };
    });
  }

  /**
   * Switches a conversation's active CLI provider in place, archiving any established native segment
   * onto `segments[]` so multi-CLI history stitches cleanly on future loads without discarding native bindings.
   */
  async switchProvider(
    id: string,
    options: {
      providerId: ProviderId;
      selectedModel?: string;
      roleId?: string | null;
    },
  ): Promise<ConversationMetadataSnapshot | null> {
    if (typeof options.roleId === 'string' && !this.#isLiveRole(options.roleId)) {
      throw new Error(`Unknown role: ${options.roleId}`);
    }
    const conversation = this.#getRecord(id);
    if (!conversation) return null;

    const normalizedModel = normalizeProviderModelSelection(
      options.providerId,
      this.deps.getSettings(),
      options.selectedModel,
    ) ?? trimmedString(options.selectedModel);

    return this.#enqueuePersistence(id, async () => {
      if (!this.#canWriteConversation(conversation)) return null;

      const sameProvider = conversation.providerId === options.providerId;
      if (sameProvider) {
        const nextRoleId = options.roleId !== undefined ? (options.roleId ?? undefined) : conversation.roleId;
        const nextModel = normalizedModel ?? conversation.selectedModel;
        if (conversation.selectedModel === nextModel && conversation.roleId === nextRoleId) {
          return this.#metadataSnapshot(conversation);
        }
        if (normalizedModel !== undefined) {
          conversation.selectedModel = normalizedModel;
          this.modelRecovery.markSelectedModelMutation(conversation);
        }
        if (options.roleId !== undefined) {
          (conversation as { roleId?: string }).roleId = nextRoleId;
        }
        await this.#writeMetadata(conversation);
        return this.#metadataSnapshot(conversation);
      }

      const binding = this.executionBindings.get(id);
      if (binding) {
        this.executionBindings.release(id, binding.bindingId);
        this.executionBindings.delete(id);
      }

      const hasOutgoingState = Boolean(
        conversation.sessionId
        || (conversation.providerState && Object.keys(conversation.providerState).length > 0),
      );
      const nextSegments: ConversationSegment[] = [...(conversation.segments ?? []).map(segment => structuredClone(segment))];
      if (hasOutgoingState) {
        const outgoingHistory = this.deps.providers.getConversationHistoryService(conversation.providerId);
        const vaultPath = this.deps.getVaultPath();
        const persistedOutgoingState = outgoingHistory.buildPersistedProviderState
          ? outgoingHistory.buildPersistedProviderState(conversation, {
            getNativeHistory: () => ({
              vaultPath,
              pathContext: this.#getHistoryPathContext(conversation.providerId, vaultPath),
            }),
          })
          : conversation.providerState;
        nextSegments.push({
          providerId: conversation.providerId,
          sessionId: conversation.sessionId,
          ...(conversation.selectedModel ? { selectedModel: conversation.selectedModel } : {}),
          ...(conversation.roleId ? { roleId: conversation.roleId } : {}),
          ...(persistedOutgoingState && Object.keys(persistedOutgoingState).length > 0
            ? { providerState: structuredClone(persistedOutgoingState) }
            : {}),
          ...(conversation.resumeAtMessageId ? { resumeAtMessageId: conversation.resumeAtMessageId } : {}),
          endedAt: Date.now(),
        });
      }

      (conversation as { providerId: ProviderId }).providerId = options.providerId;
      conversation.selectedModel = normalizedModel;
      conversation.sessionId = null;
      conversation.providerState = undefined;
      conversation.resumeAtMessageId = undefined;
      conversation.modelRecoverySource = undefined;
      conversation.usage = undefined;
      if (options.roleId !== undefined) {
        (conversation as { roleId?: string }).roleId = options.roleId ?? undefined;
      }
      (conversation as { segments?: ConversationSegment[] }).segments = nextSegments.length > 0 ? nextSegments : undefined;

      this.modelRecovery.markSelectedModelMutation(conversation);
      this.historySeeds.delete(id);
      this.#invalidateConversation(id);
      await this.#writeMetadata(conversation);
      return this.#metadataSnapshot(conversation);
    });
  }

  #isLiveProject(projectId: string): boolean {
    const project = this.deps.projects?.get(projectId);
    return project != null && !project.isArchived;
  }

  #isLiveRole(roleId: string): boolean {
    const role = this.deps.roles?.get(roleId);
    return role != null && !role.isArchived;
  }

  /**
   * Serializes a metadata decision through persistence and committed publication.
   * `createPatch` must return a repository-owned patch; it is committed without another copy.
   * A `transcript` refreshes the provider state derived from it, against the binding this write commits.
   */
  #mutateMetadata(
    id: string,
    createPatch: (conversation: Conversation) => ConversationMetadataPatch | null,
    transcript?: readonly ChatMessage[],
  ): Promise<void> {
    const conversation = this.#getRecord(id);
    if (!conversation) return Promise.resolve();
    const generation = this.#getConversationGeneration(id);
    return this.#enqueuePersistence(id, async () => {
      if (!this.#canWriteConversation(conversation)) return;
      const patch = createPatch(conversation);
      if (!patch) return;
      const isSuperseded = (): boolean => {
        const deletion = this.#deletionState(id);
        return this.#getConversationGeneration(id) !== generation
          && !(deletion?.conversation === conversation && deletion.generation === generation);
      };
      const discardSupersededSessionFields = (): void => {
        if (!isSuperseded()) return;
        delete patch.sessionId;
        delete patch.providerState;
        delete patch.resumeAtMessageId;
        delete patch.messages;
      };
      discardSupersededSessionFields();
      const next = { ...conversation, ...patch };
      // Owned before the write, so the record publishes the projection the write persisted.
      if (transcript && !isSuperseded()) next.providerState = structuredClone(this.#deriveTranscriptState(next, transcript));
      await this.#writeMetadata(next);
      if (!this.#isConversationRetained(conversation)) return;
      // A binding superseded during the write drops its session fields but keeps an unrelated title or pin edit.
      discardSupersededSessionFields();
      // update() already cloned caller input and #writeMetadata keeps only its own projection.
      const { messages: seed, ...recordPatch } = patch;
      Object.assign(conversation, recordPatch);
      if (seed?.length) this.historySeeds.set(id, seed);
      else if (seed) this.historySeeds.delete(id);
      // Derived state belongs to the binding it was derived against.
      if (transcript && !isSuperseded()) conversation.providerState = next.providerState;
      if ('sessionId' in patch || 'providerState' in patch || 'resumeAtMessageId' in patch) {
        this.#invalidateConversation(id);
      }
    });
  }

  /**
   * Rewrites unhydrated metadata whose provider state duplicates native history. Writes run one
   * at a time through the persistence queue so this background pass never competes with startup.
   */
  async compactPersistedProviderState(isStopped: () => boolean): Promise<number> {
    const vaultPath = this.deps.getVaultPath();
    const checks = new Map<ProviderId, ((input: ProviderHistoryInput) => boolean) | null>();
    const getCheck = (providerId: ProviderId): ((input: ProviderHistoryInput) => boolean) | null => {
      if (!checks.has(providerId)) {
        const historyService = this.deps.providers.getRegisteredProviderIds().includes(providerId)
          ? this.deps.providers.getConversationHistoryService(providerId)
          : null;
        const pathContext = this.#getHistoryPathContext(providerId, vaultPath);
        checks.set(providerId, historyService?.hasRedundantPersistedState
          ? input => historyService.hasRedundantPersistedState!(input, vaultPath, pathContext)
          : null);
      }
      return checks.get(providerId)!;
    };
    let compacted = 0;
    for (const { id, providerId } of [...this.conversations]) {
      if (isStopped()) break;
      const current = this.#getRecord(id);
      const isRedundant = current && !this.#isReconciled(id) ? getCheck(providerId) : null;
      if (!current || !isRedundant || !(
        isRedundant(current)
        || (current.modelRecoverySource && isRedundant({ ...current.modelRecoverySource, messages: [] }))
      )) continue;
      try {
        await this.#enqueuePersistence(id, async () => {
          const record = this.#getRecord(id);
          if (isStopped() || !record || this.#isReconciled(id)) return;
          if (!this.#canWriteConversation(record)) return;
          await this.#writeMetadata(record);
          compacted += 1;
        });
      } catch {
        // Best effort: the next save or launch retries.
      }
    }
    return compacted;
  }

  async persistConversations(
    conversations: readonly ConversationMetadataSnapshot[],
  ): Promise<void> {
    await Promise.all(
      conversations.map((snapshot) => {
        const record = this.#resolveSnapshot(snapshot);
        return record ? this.save(record) : Promise.resolve();
      }),
    );
  }

  registerHistoricalModelRecoverySources(
    conversations: readonly Conversation[],
  ): void {
    this.modelRecovery.registerSources(conversations);
  }

  async recoverMissingSelectedModels(): Promise<Conversation[]> {
    const recovered = await this.modelRecovery.recoverMissing(this.conversations);
    return recovered.map(record => this.#snapshot(record));
  }

  async rewriteLinkedContentPaths(
    oldPath: string,
    newPath: string,
    options: { includeDescendants?: boolean } = {},
  ): Promise<void> {
    const normalizedOldPath = normalizeLinkedContentPath(oldPath);
    const normalizedNewPath = normalizeLinkedContentPath(newPath);
    if (
      normalizedOldPath === null
      || normalizedNewPath === null
      || normalizedOldPath === normalizedNewPath
    ) {
      return;
    }

    const rename: LinkedContentPathRename = {
      oldPath: normalizedOldPath,
      newPath: normalizedNewPath,
      includeDescendants: options.includeDescendants ?? false,
    };
    this.linkedContentPathRenames.push(rename);
    const changed = this.conversations.filter(conversation => (
      this.#applyLinkedContentPathRename(conversation, rename)
    ));
    await this.persistConversations(changed);
  }

  registerExecutionBinding(
    conversationId: string,
    bindingId: string,
    providerGeneration: number,
  ): void {
    this.executionBindings.register(conversationId, bindingId, providerGeneration);
  }

  persistExecutionSnapshot(
    conversationId: string,
    bindingId: string,
    providerGeneration: number,
    snapshot: ProviderSessionSnapshot,
  ): Promise<boolean> {
    return this.executionBindings.persistSnapshot(
      conversationId,
      bindingId,
      providerGeneration,
      snapshot,
    );
  }

  releaseExecutionBinding(
    conversationId: string,
    bindingId: string,
  ): void {
    this.executionBindings.release(conversationId, bindingId);
  }

  assertConversationExecutionAuthority(
    conversationId: string,
    bindingId: string,
    providerGeneration: number,
  ): Promise<void> {
    return this.executionBindings.assertAuthority(conversationId, bindingId, providerGeneration);
  }

  async recordConversationActivity(conversationId: string, timestamp: number): Promise<void> {
    const conversation = this.#getRecord(conversationId);
    if (!conversation) return;
    conversation.lastActivityAt = Math.max(conversation.lastActivityAt, timestamp);
    await this.save(conversation);
  }

  /**
   * The provider's opaque revision of a conversation's live native history, compared by sessions to
   * notice changes made outside Claudian. Null when the record is gone or the provider cannot tell.
   */
  async readNativeHistoryRevision(id: string): Promise<string | null> {
    const conversation = this.#getRecord(id);
    if (!conversation) return null;
    const vaultPath = this.deps.getVaultPath();
    try {
      return await this.deps.providers.getConversationHistoryService(conversation.providerId).readNativeHistoryRevision(
        {
          sessionId: conversation.sessionId,
          providerState: conversation.providerState,
          resumeAtMessageId: conversation.resumeAtMessageId,
          // Revisions describe the native store; cached messages play no part.
          messages: [],
        },
        vaultPath,
        this.#getHistoryPathContext(conversation.providerId, vaultPath),
      );
    } catch {
      return null;
    }
  }

  /**
   * Ends a session's hold on a conversation, after admitted writes and history reads settle: the next load checks
   * the binding again and stored provider state shrinks to what native history lacks.
   */
  async releaseHistory(id: string, canRelease: () => boolean): Promise<boolean> {
    // The reader owns hydration errors; cleanup still rechecks whether history may be released.
    await this.#pendingCheck(id)?.catch(() => undefined);
    await this.historyLoads.get(id)?.promise.catch(() => undefined);
    return this.#enqueuePersistence(id, async () => {
      const conversation = this.#getRecord(id);
      // A deleted record retains no history, so its session can drop the model.
      if (!conversation) return true;
      if (!canRelease() || this.#pendingCheck(id) || this.historyLoads.has(id)) return false;
      // Saves keep transcript-derived state whole; once no session holds the conversation, keep what storage keeps.
      conversation.providerState = this.toSessionMetadata(conversation).providerState;
      this.#invalidateConversation(id);
      return true;
    });
  }

  /**
   * Checks the native binding and recovers the model without reading history, for readers of the binding.
   * A checked binding is not checked again until it changes.
   */
  async ensureReconciled(id: string): Promise<ConversationMetadataSnapshot | null> {
    const generation = this.#getConversationGeneration(id);
    const record = await this.#ensureReconciledRecord(id);
    if (!record) return null;
    this.#keepReconciled(id, generation);
    return this.#metadataSnapshot(record);
  }

  /**
   * Reads history from native storage, together with a seed no session has saved yet. The repository keeps no
   * copy: the caller owns the returned messages. Only a load `forSession` keeps its binding check for later
   * binding reads; another reader's check, and a model it could not recover, are not reused.
   */
  async loadHistory(id: string, options: { forSession?: boolean } = {}): Promise<Conversation | null> {
    const generation = this.#getConversationGeneration(id);
    const inFlight = this.historyLoads.get(id);
    const joined = inFlight?.generation === generation;
    let load = joined ? inFlight.promise : null;
    if (!load) {
      const started = this.#loadHistory(id).finally(() => {
        if (this.historyLoads.get(id)?.promise === started) this.historyLoads.delete(id);
      });
      this.historyLoads.set(id, { generation, promise: started });
      load = started;
    }
    let loaded: Awaited<typeof load>;
    try {
      loaded = await load;
    } finally {
      if (!options.forSession) this.modelRecovery.forgetUnresolved(id);
    }
    if (!loaded || this.#getRecord(id) !== loaded.record) return null;
    if (options.forSession) this.#keepReconciled(id, generation);
    // Callers joining a load get their own copy; the transcript is otherwise handed over as read.
    return this.#snapshotWith(loaded.record, joined ? structuredClone(loaded.messages) : loaded.messages);
  }

  async #loadHistory(id: string): Promise<{ record: Conversation; messages: ChatMessage[] } | null> {
    const record = await this.#ensureReconciledRecord(id);
    if (!record) return null;
    const generation = this.#getConversationGeneration(id);
    const messages = await this.#hydrateProviderHistory(record);
    return messages && this.#isConversationCurrent(record, generation) ? { record, messages } : null;
  }

  async #ensureReconciledRecord(id: string): Promise<Conversation | null> {
    const conversation = this.#getRecord(id);
    if (!conversation) {
      return null;
    }

    const generation = this.#getConversationGeneration(id);
    const existing = this.bindingChecks.get(id);
    if (existing?.phase === 'checking' && existing.generation === generation) {
      return existing.promise;
    }

    const wasReconciled = this.#isReconciled(id);
    const promise = wasReconciled
      ? this.#recoverReconciledModel(conversation, generation)
      : this.#reconcileConversation(id, generation);
    const check: PendingBindingCheck = { phase: 'checking', generation, promise, keep: wasReconciled };
    this.bindingChecks.set(id, check);
    try {
      return await promise;
    } finally {
      if (this.bindingChecks.get(id) === check) {
        if (check.keep) this.bindingChecks.set(id, { phase: 'reconciled', generation });
        else this.bindingChecks.delete(id);
      }
    }
  }

  #isReconciled(id: string): boolean {
    const check = this.bindingChecks.get(id);
    const generation = this.#getConversationGeneration(id);
    return check?.generation === generation && (check.phase === 'reconciled' || check.keep);
  }

  /**
   * Keeps a check made under `generation` while that binding is current. A check still in flight for it is marked,
   * and keeps itself when it settles.
   */
  #keepReconciled(id: string, generation = this.#getConversationGeneration(id)): void {
    if (this.#getConversationGeneration(id) !== generation) return;
    const check = this.bindingChecks.get(id);
    if (check?.phase === 'checking' && check.generation === generation) check.keep = true;
    else this.bindingChecks.set(id, { phase: 'reconciled', generation });
  }

  #pendingCheck(id: string): Promise<Conversation | null> | undefined {
    const check = this.bindingChecks.get(id);
    return check?.phase === 'checking' ? check.promise : undefined;
  }

  async #recoverReconciledModel(
    conversation: Conversation,
    generation: number,
  ): Promise<Conversation | null> {
    await this.modelRecovery.ensureSelectedModel(conversation);
    return this.#isConversationCurrent(conversation, generation)
      ? conversation
      : null;
  }

  async #reconcileConversation(
    id: string,
    generation: number,
  ): Promise<Conversation | null> {
    const conversation = this.#getRecord(id);
    if (!conversation) {
      return null;
    }

    if (!await this.#reconcileProviderSession(conversation)) return null;
    if (!this.#isConversationCurrent(conversation, generation)) return null;
    await this.modelRecovery.ensureSelectedModel(conversation);
    // Callers that keep the check publish it; a transient reader's check is not reused.
    return this.#isConversationCurrent(conversation, generation) ? conversation : null;
  }

  getSummary(id: string): ConversationSummary | null {
    const record = this.#getRecord(id);
    return record ? {
      id: record.id, providerId: record.providerId, title: record.title,
      selectedModel: record.selectedModel, isPinned: record.isPinned,
      ...(record.isArchived ? { isArchived: true } : {}),
      ...(record.projectId ? { projectId: record.projectId } : {}),
      ...(record.roleId ? { roleId: record.roleId } : {}),
      ...(record.segments?.length ? { segmentCount: record.segments.length } : {}),
      ...(record.usage ? { usage: { model: record.usage.model } } : {}),
    } : null;
  }

  /**
   * A detached metadata projection, fenced like every snapshot; mutation authority stays inside the repository.
   * History is read through `loadHistory`.
   */
  getMetadataSync(id: string): ConversationMetadataSnapshot | null {
    const record = this.#getRecord(id);
    return record ? this.#metadataSnapshot(record) : null;
  }

  #metadataSnapshot(record: Conversation): ConversationMetadataSnapshot {
    const { messages: _messages, ...metadata } = record;
    const snapshot = structuredClone(metadata);
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  /** A snapshot carrying history the caller owns instead of a copy of the record's. */
  #snapshotWith(record: Conversation, messages: ChatMessage[]): Conversation {
    const { messages: _messages, ...metadata } = record;
    const snapshot: Conversation = { ...structuredClone(metadata), messages };
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  #snapshot(record: Conversation): Conversation {
    const snapshot = structuredClone(record);
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  isCurrentSnapshot(snapshot: ConversationMetadataSnapshot): boolean {
    return this.#resolveSnapshot(snapshot) !== null;
  }

  #resolveSnapshot(snapshot: ConversationMetadataSnapshot): Conversation | null {
    const current = this.#getRecord(snapshot.id);
    return current && current === (this.snapshots.get(snapshot)?.record ?? snapshot) ? current : null;
  }

  #getRecord(id: string): Conversation | null {
    return this.recordsById.get(id) ?? null;
  }

  list(): ConversationMeta[] {
    return this.conversations.map(conversation => this.#toMeta(conversation));
  }

  #toMeta(conversation: Conversation): ConversationMeta {
    return {
      id: conversation.id,
      providerId: conversation.providerId,
      selectedModel: conversation.selectedModel,
      title: conversation.title,
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      linkedContentPath: conversation.linkedContentPath,
      projectId: conversation.projectId,
      roleId: conversation.roleId,
      ...(conversation.segments?.length
        ? { segments: conversation.segments.map(segment => structuredClone(segment)) }
        : {}),
      ...(conversation.origin ? { origin: { ...conversation.origin } } : {}),
      isPinned: conversation.isPinned,
      isArchived: conversation.isArchived,
      titleGenerationStatus: conversation.titleGenerationStatus,
      isLegacySession: this.#isLegacyMetadataTarget(conversation.id),
      hasSessionReference: Boolean(
        conversation.sessionId || conversation.segments?.some(segment => Boolean(segment.sessionId)),
      ),
    };
  }

  isSelectedModelPublicationSafe(conversation: Conversation): boolean {
    return this.modelRecovery.isPublicationSafe(conversation);
  }

  async reconcileSelectedModels(providerId: ProviderId): Promise<Conversation[]> {
    const changed = await this.modelRecovery.reconcileProvider(this.conversations, providerId);
    return changed.map(record => this.#snapshot(record));
  }

  #applyLinkedContentPathRenamesToHydratedConversation(
    conversation: Conversation,
  ): boolean {
    const originalPath = conversation.linkedContentPath;
    let currentPath = normalizeLinkedContentPath(originalPath) ?? undefined;
    for (const rename of this.linkedContentPathRenames) {
      if (!currentPath) break;
      currentPath = this.#rewriteLinkedContentPath(currentPath, rename) ?? currentPath;
    }
    if (currentPath === originalPath) return false;

    this.#assignLinkedContentPath(conversation, currentPath);
    return true;
  }

  #applyLinkedContentPathRename(
    conversation: Conversation,
    rename: LinkedContentPathRename,
  ): boolean {
    const currentPath = normalizeLinkedContentPath(conversation.linkedContentPath) ?? undefined;
    if (!currentPath) return false;
    const rewrittenPath = this.#rewriteLinkedContentPath(currentPath, rename);
    if (!rewrittenPath || rewrittenPath === currentPath) return false;

    this.#assignLinkedContentPath(conversation, rewrittenPath);
    return true;
  }

  #rewriteLinkedContentPath(
    contentPath: string,
    rename: LinkedContentPathRename,
  ): string | null {
    return rewriteVaultPathAfterRename(
      contentPath,
      rename.oldPath,
      rename.newPath,
      rename.includeDescendants,
    );
  }

  #normalizeLinkedContentPath(conversation: Conversation): void {
    const path = normalizeLinkedContentPath(conversation.linkedContentPath)
      ?? undefined;
    this.#assignLinkedContentPath(conversation, path);
  }

  #assignLinkedContentPath(
    conversation: Conversation,
    path: string | undefined,
  ): void {
    const mutableConversation = conversation as MutableLinkedContentConversation;
    if (path === undefined) {
      delete mutableConversation.linkedContentPath;
      return;
    }
    mutableConversation.linkedContentPath = path;
  }

  async #reconcileProviderSession(
    conversation: Conversation,
  ): Promise<boolean> {
    const historyService = this.deps.providers.getConversationHistoryService(
      conversation.providerId,
    );

    const vaultPath = this.deps.getVaultPath();
    const pathContext = this.#getHistoryPathContext(
      conversation.providerId,
      vaultPath,
    );
    if (!historyService.getConversationSessionAvailability) return true;
    try {
      const availability = await this.#readProviderHistory(conversation, async input => ({
        outcome: await historyService.getConversationSessionAvailability!(input, vaultPath, pathContext),
      }));
      if (!availability.current) return false;
      if (
        availability.value !== 'relocated'
        || !historyService.prepareRelocatedConversationSession
      ) return true;
      const outcome = await this.#readProviderHistory(conversation, async input => {
        const changes = await historyService.prepareRelocatedConversationSession!(input, vaultPath, pathContext);
        return { outcome: changes !== null, changes: changes ?? undefined };
      }, changed => changed);
      return outcome.current;
    } catch {
      // Failed reads only discard their isolated draft.
      return true;
    }
  }

  /** The record's history across archived segments plus the active segment; null when superseded. */
  async #hydrateProviderHistory(
    conversation: Conversation,
  ): Promise<ChatMessage[] | null> {
    const vaultPath = this.deps.getVaultPath();
    const segments = conversation.segments ?? [];
    const seenIds = new Set<string>();
    const archivedMessages: ChatMessage[] = [];
    const registeredProviders = new Set(this.deps.providers.getRegisteredProviderIds());

    const pushSegmentMessages = (
      segmentMessages: ChatMessage[],
      prefix: string,
      meta: {
        segmentIndex: number;
        providerId: ProviderId;
        selectedModel?: string;
        roleId?: string;
        clearNativeCheckpoints: boolean;
      },
      target: ChatMessage[],
      applyProvenance: boolean,
    ): void => {
      const idRemap = new Map<string, string>();
      for (const message of segmentMessages) {
        if (seenIds.has(message.id)) {
          const nextId = `${prefix}-${message.id}`;
          idRemap.set(message.id, nextId);
          message.id = nextId;
        }
        seenIds.add(message.id);
        if (message.responseContinuationOf && idRemap.has(message.responseContinuationOf)) {
          message.responseContinuationOf = idRemap.get(message.responseContinuationOf);
        }
        if (applyProvenance) {
          message.segmentIndex ??= meta.segmentIndex;
          message.responderProviderId ??= meta.providerId;
          if (meta.selectedModel && !message.responderModel) message.responderModel = meta.selectedModel;
          if (meta.roleId && !message.responderRoleId) message.responderRoleId = meta.roleId;
        }
        if (meta.clearNativeCheckpoints) {
          delete message.userMessageId;
          delete message.assistantMessageId;
          delete message.treeBranches;
        }
        target.push(message);
      }
    };

    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
      const segment = segments[segmentIndex];
      if (!registeredProviders.has(segment.providerId)) continue;
      const hasSegmentState = Boolean(
        segment.sessionId || (segment.providerState && Object.keys(segment.providerState).length > 0),
      );
      if (!hasSegmentState) continue;

      try {
        const segmentHistoryService = this.deps.providers.getConversationHistoryService(segment.providerId);
        const segmentInput: ProviderHistoryInput = structuredClone({
          sessionId: segment.sessionId,
          providerState: segment.providerState,
          resumeAtMessageId: segment.resumeAtMessageId,
          messages: [],
          createdAt: conversation.createdAt,
          lastActivityAt: segment.endedAt,
        });
        const { messages: segMessages } = await segmentHistoryService.hydrateConversationHistory(
          segmentInput,
          vaultPath,
          this.#getHistoryPathContext(segment.providerId, vaultPath),
        ) ?? {};
        if (segMessages?.length) {
          pushSegmentMessages(segMessages, `seg-${segmentIndex}`, {
            segmentIndex,
            providerId: segment.providerId,
            selectedModel: segment.selectedModel,
            roleId: segment.roleId,
            clearNativeCheckpoints: true,
          }, archivedMessages, true);
        }
      } catch {
        // An unavailable historical CLI log must not discard the rest of the multi-CLI timeline.
      }
    }

    const activeSegmentIndex = segments.length;
    const hasActiveNativeState = Boolean(
      conversation.sessionId
      || (conversation.providerState && Object.keys(conversation.providerState).length > 0)
      || this.historySeeds.has(conversation.id),
    );
    if (segments.length > 0 && !hasActiveNativeState) {
      return archivedMessages;
    }

    let messages: ChatMessage[] = [];
    const outcome = await this.#readProviderHistory(conversation, async (input) => {
      const { messages: history, ...changes } = await this.deps.providers
        .getConversationHistoryService(conversation.providerId)
        .hydrateConversationHistory(input, vaultPath, this.#getHistoryPathContext(conversation.providerId, vaultPath)) ?? {};
      // Without newer history, the seed (the input's own copy) is the history.
      messages = history ?? [...input.messages];
      return { outcome: undefined, changes };
    });
    // Stored provider state stays as read: an incomplete read must not derive it from missing messages.
    if (!outcome.current) return null;

    const shouldStampProvenance = segments.length > 0 || Boolean(conversation.roleId);
    if (!shouldStampProvenance) {
      return messages;
    }
    const stitched = [...archivedMessages];
    pushSegmentMessages(messages, `seg-${activeSegmentIndex}`, {
      segmentIndex: activeSegmentIndex,
      providerId: conversation.providerId,
      selectedModel: conversation.selectedModel,
      roleId: conversation.roleId,
      clearNativeCheckpoints: false,
    }, stitched, true);
    return stitched;
  }

  /** History a record arrives with is a seed: no session has saved it, and the record keeps none. */
  #adoptSeed(conversation: Conversation): void {
    if (conversation.messages.length === 0) return;
    this.historySeeds.set(conversation.id, conversation.messages);
    this.#keepReconciled(conversation.id);
    this.#adoptTranscriptState(conversation, conversation.messages);
    conversation.messages = [];
  }

  /** Keeps transcript-derived provider state current, since the record keeps no session's transcript. */
  #adoptTranscriptState(conversation: Conversation, messages: readonly ChatMessage[]): void {
    conversation.providerState = structuredClone(this.#deriveTranscriptState(conversation, messages));
  }

  /** Provider state with what the provider derives from `messages`; the result may share their objects. */
  #deriveTranscriptState(
    conversation: Conversation,
    messages: readonly ChatMessage[],
  ): Conversation['providerState'] {
    const historyService = this.deps.providers.getConversationHistoryService(conversation.providerId);
    if (!historyService.deriveTranscriptProviderState) return conversation.providerState;
    const vaultPath = this.deps.getVaultPath();
    return historyService.deriveTranscriptProviderState({
      sessionId: conversation.sessionId,
      providerState: conversation.providerState,
      resumeAtMessageId: conversation.resumeAtMessageId,
      messages: messages as ChatMessage[],
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
    }, { getNativeHistory: () => ({ vaultPath, pathContext: this.#getHistoryPathContext(conversation.providerId, vaultPath) }) });
  }

  /** Publish explicit native-history updates only while their captured binding remains current. */
  async #readProviderHistory<T>(
    conversation: Conversation,
    read: (input: ProviderHistoryInput) => Promise<ProviderHistoryResult<T>>,
    shouldPersist: (value: T) => boolean = () => false,
  ): Promise<{ current: false } | { current: true; value: T }> {
    const generation = this.#getConversationGeneration(conversation.id);
    // Reads must not decide against a binding whose replacement is still committing.
    const pendingWrite = this.persistenceQueues.get(conversation.id);
    if (pendingWrite) await pendingWrite;
    if (!this.#isConversationCurrent(conversation, generation)) return { current: false };
    const fields = ['sessionId', 'providerState', 'resumeAtMessageId'] as const;
    const before = fields.map(field => conversation[field]);
    const seed = this.historySeeds.get(conversation.id);
    const input: ProviderHistoryInput = structuredClone({
      sessionId: conversation.sessionId,
      providerState: conversation.providerState,
      resumeAtMessageId: conversation.resumeAtMessageId,
      messages: seed ?? [],
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
    });
    const { outcome: value, changes } = await read(input);
    // A transcript in a patch belongs to the caller that asked for history, never to the record.
    const { messages: _messages, ...patch } = changes ?? {};
    const isCurrent = (): boolean => (
      this.#isConversationCurrent(conversation, generation)
      && fields.every((field, index) => conversation[field] === before[index])
      && this.historySeeds.get(conversation.id) === seed
    );
    if (!isCurrent()) return { current: false };
    if (shouldPersist(value)) {
      const persisted = await this.#enqueuePersistence(conversation.id, async () => {
        if (!this.#canWriteConversation(conversation) || !isCurrent()) return false;
        await this.#writeMetadata({ ...conversation, ...patch });
        return true;
      });
      if (!persisted || !isCurrent()) return { current: false };
    }
    // Readers hand over freshly built changes; copying a hydrated transcript again would double its memory.
    Object.assign(conversation, patch);
    return { current: true, value };
  }

  private save(conversation: Conversation): Promise<void> {
    return this.#enqueuePersistence(conversation.id, async () => {
      // Flush the current projection; a binding change does not cancel its metadata.
      if (!this.#canWriteConversation(conversation)) return;
      await this.#writeMetadata(conversation);
    });
  }

  /** A committed write also belongs in the projection retained for deletion rollback. */
  #isConversationRetained(conversation: Conversation): boolean {
    return this.#getRecord(conversation.id) === conversation
      || this.#deletionState(conversation.id)?.conversation === conversation;
  }

  /** The projection retained while a deletion's metadata removal is in flight. */
  #deletionState(id: string): ConversationDeletionState | null {
    const deletion = this.deletedConversations.get(id);
    return deletion?.phase === 'removing' ? deletion.state : null;
  }

  #canWriteConversation(
    conversation: Conversation,
  ): boolean {
    return (
      this.#getRecord(conversation.id) === conversation
      && !this.deletedConversations.has(conversation.id)
    );
  }

  #writeMetadata(conversation: Conversation): Promise<void> {
    // Metadata excludes message history: snapshot the projection, not the whole conversation.
    // The shallow copy keeps projection-time repairs off the caller's record.
    const metadata = structuredClone(this.toSessionMetadata({ ...conversation }));
    const target = this.#requireMetadataTarget(conversation.id);
    return target === 'device'
      ? this.persistence.saveMetadata(metadata)
      : this.persistence.saveMetadata(metadata, target);
  }

  #requireMetadataTarget(conversationId: string): SessionMetadataAuthority {
    const authority = this.metadataTargets.get(conversationId);
    if (!authority) {
      throw new Error(`Conversation metadata ownership is unresolved: ${conversationId}`);
    }
    return authority;
  }

  #isLegacyMetadataTarget(conversationId: string): boolean {
    return this.metadataTargets.get(conversationId) === 'unscoped';
  }

  private toSessionMetadata(conversation: Conversation): SessionMetadata {
    const linkedContentPath = normalizeLinkedContentPath(conversation.linkedContentPath) ?? undefined;
    const historyService = this.deps.providers.getConversationHistoryService(
      conversation.providerId,
    );
    const getNativeHistory = () => {
      const vaultPath = this.deps.getVaultPath();
      return { vaultPath, pathContext: this.#getHistoryPathContext(conversation.providerId, vaultPath) };
    };
    const providerState = historyService.buildPersistedProviderState
      ? historyService.buildPersistedProviderState(conversation, { getNativeHistory })
      : conversation.providerState;
    const modelRecoverySource = !trimmedString(conversation.selectedModel)
      && conversation.modelRecoverySource
      ? cloneModelRecoverySource(conversation.modelRecoverySource)
      : undefined;
    if (modelRecoverySource && historyService.buildPersistedProviderState) {
      modelRecoverySource.providerState = historyService.buildPersistedProviderState(
        modelRecoverySource,
        { getNativeHistory },
      );
    }
    return {
      id: conversation.id,
      providerId: conversation.providerId,
      title: conversation.title,
      titleGenerationStatus: conversation.titleGenerationStatus,
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      sessionId: conversation.sessionId,
      selectedModel: conversation.selectedModel,
      providerState:
        providerState && Object.keys(providerState).length > 0
          ? providerState
          : undefined,
      ...(modelRecoverySource ? { modelRecoverySource } : {}),
      linkedContentPath,
      projectId: conversation.projectId,
      roleId: conversation.roleId,
      ...(conversation.segments?.length
        ? { segments: conversation.segments.map(segment => structuredClone(segment)) }
        : {}),
      ...(conversation.origin ? { origin: { ...conversation.origin } } : {}),
      isPinned: conversation.isPinned,
      isArchived: conversation.isArchived,
      usage: conversation.usage,
      resumeAtMessageId: conversation.resumeAtMessageId,
    };
  }

  /**
   * Runs after the durable removal leaves the persistence queue: feature cleanup can await
   * session work that writes or releases this record through the same queue. Concurrent
   * retries join the cleanup already in flight.
   */
  #finalizeDeletedConversation(id: string): Promise<void> {
    const pending = this.deletionCleanups.get(id);
    if (pending) return pending;
    const cleanup = this.#runDeletedConversationCleanup(id)
      .finally(() => this.deletionCleanups.delete(id));
    this.deletionCleanups.set(id, cleanup);
    return cleanup;
  }

  async #runDeletedConversationCleanup(id: string): Promise<void> {
    let callbackError: unknown;
    try {
      await this.deps.onConversationDeleted(id);
    } catch (error) {
      callbackError = error;
    }

    if (callbackError !== undefined) {
      throw asError(callbackError);
    }
    this.metadataTargets.delete(id);
  }

  #enqueuePersistence<T>(
    conversationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.persistenceQueues.get(conversationId)
      ?? Promise.resolve();
    const result = previous
      .catch(() => undefined)
      .then(operation);
    const barrier = result.then(
      () => undefined,
      () => undefined,
    );
    this.persistenceQueues.set(conversationId, barrier);
    void barrier.finally(() => {
      if (this.persistenceQueues.get(conversationId) === barrier) {
        this.persistenceQueues.delete(conversationId);
      }
    });
    return result;
  }

  #getHistoryPathContext(
    providerId: ProviderId,
    vaultPath: string | null = this.deps.getVaultPath(),
  ): ProviderHistoryPathContext {
    return {
      ...createProviderHistoryPathContext(this.deps.getSettings(), providerId, vaultPath),
      ensureWorkspace: this.deps.ensureProviderWorkspace
        ? () => this.deps.ensureProviderWorkspace!(providerId)
        : undefined,
    };
  }

  #getConversationGeneration(id: string): number {
    return this.conversationGenerations.get(id) ?? 0;
  }

  #invalidateConversation(id: string): void {
    this.modelRecovery.forget(id);
    this.conversationGenerations.set(
      id,
      this.#getConversationGeneration(id) + 1,
    );
  }

  #isConversationCurrent(
    conversation: Conversation,
    generation: number,
  ): boolean {
    return (
      this.#getRecord(conversation.id) === conversation
      && this.#getConversationGeneration(conversation.id) === generation
    );
  }

  private generateId(): string {
    return `conv-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  #generateDefaultTitle(): string {
    const now = new Date();
    return now.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}
