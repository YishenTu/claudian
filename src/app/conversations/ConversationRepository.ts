import type { Vault } from 'obsidian';

import { createTaskFiles } from '@/app/conversations/createTaskFiles';
import { asError, settleFailures } from '@/utils/error';
import { equalPlainData, trimmedString } from '@/utils/plainData';

import type { ProviderSessionSnapshot } from '../../core/execution';
import {
  assertLinkedContentPath,
  normalizeLinkedContentPath,
} from '../../core/path/LinkedContentPath';
import { isTaskNotePath } from '../../core/path/ProjectMemoryPath';
import { conversationSelections, getChatSettingsSnapshot } from '../../core/providers/ChatSettings';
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
  type ChatContextUpdate,
  type ChatMessage,
  type ChatParticipant,
  type ChatParticipants,
  type ChatRole,
  type Conversation,
  type ConversationContext,
  type ConversationCreateInput,
  type ConversationMatchFields,
  type ConversationMeta,
  type ConversationMetadataSnapshot,
  type ConversationMutablePatch,
  type ConversationPlacement,
  type ConversationSummary,
  hasChosenTitle,
  type RelatedChat,
  type SessionMetadata,
  TaskNoteConflictError,
} from '../../core/types';
import { rewriteVaultPathAfterRename } from '../../utils/path';
import type { ProjectService } from '../projects/ProjectService';
import type { ConversationPersistence } from '../storage/ConversationPersistenceStore';
import type {
  SessionMetadataAuthority,
  SessionMetadataReadResult,
  SessionMetadataRevalidation,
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
  ConversationRecord,
  ConversationRecordFence,
} from './ConversationRecordFence';

export interface ConversationRepositoryDeps {
  ensureProviderWorkspace?: (providerId: ProviderId) => Promise<void>;
  getSettings: () => Record<string, unknown>;
  getVaultPath: () => string | null;
  taskVault?: Vault;
  onConversationDeleted: (conversationId: string) => Promise<void>;
  onTaskFolderConflict?: (memoryPath: string) => void;
  persistence: ConversationPersistence;
  providers: ConversationProviderCatalog;
  providerSettings: ConversationProviderSettings;
  /** Membership writes accept only existing, unarchived projects. Without it no project is live. */
  projects?: Pick<ProjectService, 'get' | 'list' | 'writeTaskFolder'>;
}

interface ConversationDeletionState {
  readonly conversation: ConversationRecord;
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

interface VaultPathRename {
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
  'profileId',
  'chatRole',
  'chatMembership',
  'orchestratorId',
  'taskFolderPath',
  'origin',
  'isPinned',
  'isArchived',
] as const;

/** Only the repository's placement, archive and chat operations can change these fields. */
type ConversationMetadataPatch = ConversationMutablePatch & {
  projectId?: string;
  taskFolderPath?: string;
  isPinned?: boolean;
  isArchived?: boolean;
};

type MutableVaultPaths = { [K in 'linkedContentPath' | 'taskFolderPath']?: string };
type CreationMembership = Pick<ConversationRecord, 'projectId' | 'chatRole' | 'orchestratorId' | 'taskFolderPath'>;

/** A removing owner still supplies the read context until deletion commits, but cannot accept group writes. */
type Membership =
  | { phase: 'ordinary' }
  | { phase: 'pending' }
  | { phase: 'member' | 'removing'; role: ChatRole; owner: ConversationRecord };

type PendingBindingCheck = {
  phase: 'checking';
  generation: number;
  promise: Promise<ConversationRecord | null>;
  /** Whether a check is kept once this one settles: one kept before it, or by an owner that joined it. */
  keep: boolean;
};
type BindingCheck = PendingBindingCheck | { phase: 'reconciled'; generation: number };

export class ConversationRepository {
  private conversations: ConversationRecord[] = [];
  // Only a confirmed absence can dissolve a worker's membership. An unread owner is pending from first publication.
  private readonly recordsById = new Map<string, ConversationRecord | 'absent'>();
  /**
   * Reconcile checks (model recovery for the current binding) by conversation, each valid only under the record
   * generation it was made in, so a binding change invalidates it. `checking` is in flight and history loads wait for
   * it; `reconciled` is a kept check, which also keeps stored provider state uncompacted. A check is kept only by
   * callers that own it, a session load or a binding reader;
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
  /** A session may join an ordinary read. It owns the binding until hydration fails or the session releases it. */
  private readonly historyLoads = new Map<string, {
    generation: number;
    forSession: boolean;
    promise: Promise<{ record: ConversationRecord; messages: ChatMessage[] } | null>;
  }>();
  private conversationGenerations = new Map<string, number>();
  private readonly deletedConversations = new Map<string, ConversationDeletion>();
  /** Joins the whole operation, including rollback or cleanup. Removed records outlive this promise. */
  private readonly deletions = new Map<string, Promise<void>>();
  private readonly persistenceQueues = new Map<string, Promise<void>>();
  private readonly vaultPathRenames: VaultPathRename[] = [];
  private readonly pendingVaultPathCorrectionIds = new Set<string>();
  private readonly metadataTargets = new Map<string, SessionMetadataAuthority>();
  private readonly persistence: ConversationPersistence;
  private readonly snapshots = new WeakMap<ConversationMetadataSnapshot, { record: ConversationRecord; generation: number }>();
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

  replaceAll(conversations: ConversationRecord[]): void {
    conversations = structuredClone(conversations);
    for (const conversation of this.conversations) {
      this.#invalidateConversation(conversation.id);
    }
    for (const conversation of conversations) {
      this.#reconcileVaultPaths(conversation);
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
    this.bindingChecks.clear();
    this.historySeeds.clear();
    for (const conversation of this.conversations) this.#adoptSeed(conversation);
    this.modelRecovery.clear();
    this.executionBindings.clear();
    for (const deletion of this.deletedConversations.values()) {
      if (deletion.phase === 'removing') deletion.state = null;
    }
  }

  #createShell(meta: SessionMetadata): ConversationRecord {
    return {
      id: meta.id,
      providerId: meta.providerId ?? DEFAULT_CHAT_PROVIDER_ID,
      title: meta.title,
      createdAt: meta.createdAt,
      lastActivityAt: meta.lastActivityAt,
      sessionId: meta.sessionId !== undefined ? meta.sessionId : meta.id,
      selectedModel: meta.selectedModel,
      selectedReasoning: meta.selectedReasoning,
      selectedPermissionMode: meta.selectedPermissionMode,
      selectedServiceTier: meta.selectedServiceTier,
      providerState: meta.providerState,
      modelRecoverySource: meta.modelRecoverySource,
      messages: [],
      ...(meta.linkedContentPath ? { linkedContentPath: meta.linkedContentPath } : {}),
      projectId: meta.projectId,
      profileId: meta.profileId,
      ...(meta.collaborationRole ? { chatRole: meta.collaborationRole } : {}),
      ...(meta.orchestratorId ? { orchestratorId: meta.orchestratorId } : {}),
      ...(meta.taskFolderPath ? { taskFolderPath: meta.taskFolderPath } : {}),
      ...(meta.origin ? { origin: meta.origin } : {}),
      isPinned: meta.isPinned,
      isArchived: meta.isArchived,
      usage: meta.usage,
      // No title task survives a plugin reload; expose retry for interrupted work.
      titleGenerationStatus: meta.titleGenerationStatus === 'pending' ? 'failed' : meta.titleGenerationStatus,
      resumeAtMessageId: meta.resumeAtMessageId,
    };
  }

  /** A scan owns only the unmodified records it published. Cached shells still honor confirmed removal. */
  beginMetadataScan() {
    const scanned = new Map<string, {
      snapshot: ConversationMetadataSnapshot;
      source: SessionMetadataAuthority;
      provisional: boolean;
    }>();
    return {
      publishBatch: (records: readonly SessionMetadataReadResult[]): void => {
        const shells = records.map(({ metadata }) => this.#createShell(metadata))
          .filter(shell => this.isSelectedModelPublicationSafe(shell));
        const targets = new Map(records.map(({ metadata, source }) => [metadata.id, source]));
        const added = this.mergeMetadataConversations(shells, targets);
        this.registerHistoricalModelRecoverySources(shells);
        const provisional = new Set(added.map(({ id }) => id));
        for (const [id, source] of targets) {
          const record = this.#getRecord(id);
          if (!record) continue;
          // Compare stored fields after model registration. Inherited fields can change during the scan.
          scanned.set(id, { snapshot: this.#metadataSnapshot(record, 'stored'), source, provisional: provisional.has(id) });
        }
      },
      finalize: async (checked: readonly SessionMetadataRevalidation[], canInferAbsence = true) => {
        const records: SessionMetadataReadResult[] = [];
        let changed = false;
        for (const result of checked) {
          if ('record' in result) records.push(result.record);
          if (result.status === 'unchanged') continue;
          const id = 'record' in result ? result.record.metadata.id : result.id;
          const shell = scanned.get(id);
          if (!shell || (!shell.provisional && result.status !== 'absent')) continue;
          const record = this.#resolveSnapshot(shell.snapshot);
          // A pending write, explicit assignment or live session has taken ownership. This check and
          // removal are synchronous, before any later mutation can enter the persistence queue.
          const load = this.historyLoads.get(id);
          if (!record || this.persistenceQueues.has(id) || this.metadataTargets.get(id) !== shell.source
            || this.executionBindings.get(id) || this.historySeeds.has(id) || this.#isReconciled(id)
            || (load?.forSession && load.generation === this.#getConversationGeneration(id))) continue;
          const { messages: _messages, ...metadata } = record;
          if (!equalPlainData(metadata, shell.snapshot)) continue;
          this.discardUnresolvedMetadataShells([shell.snapshot]);
          if (result.status === 'absent') this.recordAbsentMetadata(id);
          changed = true;
        }
        const added = await this.adoptStoredMetadata(records);
        if (canInferAbsence) {
          // Include workers withheld from the incremental batches for model normalization.
          for (const { orchestratorId } of this.conversations) {
            if (orchestratorId && this.recordAbsentMetadata(orchestratorId)) changed = true;
          }
        }
        let count = added;
        for (const { snapshot, provisional } of scanned.values()) {
          if (provisional && this.isCurrentSnapshot(snapshot)) count++;
        }
        return { added: count, changed: changed || count > 0 };
      },
    };
  }

  async adoptStoredMetadata(records: readonly SessionMetadataReadResult[]): Promise<number> {
    const entries = records.map(({ metadata, needsMigration, source }) => ({
      conversation: this.#createShell(metadata), needsMigration, source,
    }));
    const added = await this.adoptMetadataConversations(entries);
    this.registerHistoricalModelRecoverySources(entries.map(({ conversation }) => conversation));
    return added;
  }

  async adoptMetadataConversations(
    entries: ReadonlyArray<{
      conversation: ConversationRecord;
      needsMigration: SessionMetadataReadResult['needsMigration'];
      source: SessionMetadataReadResult['source'];
    }>,
  ): Promise<number> {
    entries = structuredClone(entries);
    for (const { conversation, source } of entries) {
      if (!this.metadataTargets.has(conversation.id)) {
        this.metadataTargets.set(conversation.id, source);
      }
    }
    // Reconciliation can persist a model before publication, so it needs the corrected path too.
    const appliedRenames = this.vaultPathRenames.length;
    for (const { conversation } of entries) {
      if (!this.#getRecord(conversation.id) && this.#reconcileVaultPaths(conversation)) {
        this.pendingVaultPathCorrectionIds.add(conversation.id);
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
    const added = this.#publishMetadata(entries.map(({ conversation }) => conversation), null, appliedRenames);
    const providerIds = new Set(entries
      .map(({ conversation }) => conversation.providerId)
      .filter(providerId => registeredProviderIds.has(providerId)));
    for (const providerId of providerIds) {
      await this.reconcileSelectedModels(providerId);
    }
    const migrations = entries
      .filter(({ conversation, needsMigration }) =>
        needsMigration || this.pendingVaultPathCorrectionIds.has(conversation.id))
      .map(({ conversation }) => this.#enqueuePersistence(
        conversation.id,
        async () => {
          const current = this.#getRecord(conversation.id);
          if (!current || !this.#canWriteConversation(current)) return;
          await this.#writeMetadata(current);
          this.pendingVaultPathCorrectionIds.delete(current.id);
        },
      ));
    await Promise.all(migrations);
    return added.filter(record => this.#getRecord(record.id) === record).length;
  }

  mergeMetadataConversations(
    conversations: ConversationRecord[],
    metadataTarget: SessionMetadataAuthority | ReadonlyMap<string, SessionMetadataAuthority> | null = 'device',
  ): Conversation[] {
    // Only conversations without a record can be adopted; clone just those.
    const incoming = conversations
      .filter(({ id }) => !this.#getRecord(id))
      .map(conversation => structuredClone(conversation));
    return this.#publishMetadata(incoming, metadataTarget, 0).map(record => this.#snapshot(record));
  }

  #publishMetadata(
    incoming: ConversationRecord[],
    metadataTarget: SessionMetadataAuthority | ReadonlyMap<string, SessionMetadataAuthority> | null,
    appliedRenames: number,
  ): ConversationRecord[] {
    const addedIds = new Set<string>();
    const added = incoming.filter(({ id }) => {
      if (this.#getRecord(id) || addedIds.has(id) || this.deletedConversations.has(id)) return false;
      addedIds.add(id);
      return true;
    });
    if (added.length === 0) return [];

    for (const conversation of added) {
      if (this.#reconcileVaultPaths(conversation, appliedRenames)) {
        this.pendingVaultPathCorrectionIds.add(conversation.id);
      }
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
      this.#adoptSeed(conversation);
    }
    return added;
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
      this.pendingVaultPathCorrectionIds.delete(shell.id);
      this.#invalidateConversation(shell.id);
    }
  }

  /** Workers follow their owner. An independent fork copies the current folder once, even at an earlier checkpoint. */
  #creationMembership({ origin, chatRole, projectId, taskFolderPath }: ConversationCreateInput = {}): CreationMembership {
    const toolStart = origin && origin.kind !== 'fork';
    const inheritProject = toolStart && projectId === undefined;
    const inheritFolder = origin?.kind === 'fork' && chatRole === 'orchestrator';
    const parent = origin && (inheritProject || inheritFolder || chatRole === 'worker')
      ? this.#getRecord(origin.conversationId) : null;
    const owner = parent && this.#requireAvailableOwner(parent);
    const destination = inheritProject ? owner?.projectId : projectId;
    const project = this.deps.projects?.get(destination);
    const liveProject = project && !project.isArchived ? project : null;
    if (toolStart && projectId !== undefined && !liveProject) {
      throw new Error(`Project "${projectId}" became unavailable during session creation`);
    }
    if (chatRole === 'worker' && owner?.chatRole === 'orchestrator') {
      if (toolStart && destination !== owner.projectId) {
        throw new Error('Workers share this chat’s project. Use "new_chat" or "quick_chat" to start in another project.');
      }
      return { chatRole: 'worker', orchestratorId: owner.id };
    }
    const folder = inheritFolder ? owner?.taskFolderPath
      : !origin && chatRole === 'orchestrator' && taskFolderPath !== undefined
        ? this.#validateTaskFolder(taskFolderPath) : undefined;
    return {
      ...(chatRole === 'orchestrator' && { chatRole }),
      ...(folder && { taskFolderPath: folder }),
      ...(liveProject && { projectId: liveProject.id }),
    };
  }

  create(options?: ConversationCreateInput): Promise<Conversation> {
    return options?.taskFolderPath !== undefined
      ? this.#writeTaskFolder(() => this.#create(options))
      : this.#create(options);
  }

  async #create(options?: ConversationCreateInput): Promise<Conversation> {
    const settings = this.deps.getSettings();
    const providerId = options?.providerId ?? DEFAULT_CHAT_PROVIDER_ID;
    const id = this.generateId();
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
    const membership = this.#creationMembership(options);
    const conversation: ConversationRecord = {
      id,
      providerId,
      title: options?.title ?? this.#generateDefaultTitle(),
      ...(options?.title !== undefined ? { titleGenerationStatus: 'manual' as const } : {}),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: null,
      selectedModel,
      ...conversationSelections(getChatSettingsSnapshot(settings, providerId, selectedModel, options)),
      messages: [],
      ...(!membership.chatRole && options?.linkedContentPath !== undefined
        && { linkedContentPath: assertLinkedContentPath(options.linkedContentPath) }),
      ...(options?.profileId ? { profileId: options.profileId } : {}),
      ...membership,
      ...(options?.origin && options.origin.kind !== 'independent' && { origin: { ...options.origin } }),
    };

    options?.onIdAllocated?.(conversation.id);
    this.metadataTargets.set(conversation.id, 'device');
    this.conversations.unshift(conversation);
    this.recordsById.set(conversation.id, conversation);
    this.#keepReconciled(conversation.id);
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
      if (this.deletedConversations.get(id)?.phase === 'removed') {
        await this.#finalizeDeletedConversation(id);
      }
      return;
    }

    const conversation = this.conversations[index];
    const check = this.bindingChecks.get(id);
    const pendingHydration = [check?.phase === 'checking' ? check.promise : undefined, this.historyLoads.get(id)?.promise]
      .filter(load => load !== undefined);
    const wasReconciled = this.#isReconciled(id);
    const appliedRenames = this.vaultPathRenames.length;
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

    try {
      await this.#enqueuePersistence(id, async () => {
        const target = this.#requireMetadataTarget(id);
        await (target === 'device'
          ? this.persistence.deleteCurrentMetadata(id)
          : this.persistence.deleteCurrentMetadata(id, target));
        this.deletedConversations.set(id, { phase: 'removed' });
        this.historySeeds.delete(id);
        this.executionBindings.delete(id);
      });
    } catch (error) {
      if (this.deletedConversations.get(id)?.phase === 'removing') {
        this.deletedConversations.delete(id);
        this.conversations.splice(
          Math.min(index, this.conversations.length),
          0,
          conversation,
        );
        this.recordsById.set(id, conversation);
        this.#invalidateConversation(id);
        if (wasReconciled) this.#keepReconciled(id);
        // While removed from the list, the record missed live vault renames.
        const pathsChanged = this.#reconcileVaultPaths(conversation, appliedRenames);
        const persisted = await this.executionBindings.replayAfterDeletionRollback(
          id,
          deletionState.executionBinding,
          deletionState.conversation,
        );
        if (pathsChanged && !persisted) await this.save(conversation);
      }
      throw error;
    }
    await this.#finalizeDeletedConversation(id);
  }

  async rename(id: string, title: string, source: 'user' | 'fallback' = 'user'): Promise<void> {
    await this.#mutateMetadata(id, conversation => {
      if (source === 'fallback' && hasChosenTitle(conversation.titleGenerationStatus)) return null;
      return {
        title: title.trim() || this.#generateDefaultTitle(),
        ...(source === 'user' && conversation.chatRole === 'orchestrator' && { titleGenerationStatus: 'manual' }),
      };
    });
  }

  /** Archived chats and deletions that can still roll back retain their task folders. */
  hasTaskFolder(folder: string): boolean {
    const path = folder.toLowerCase();
    const ownsFolder = (record: ConversationRecord) =>
      record.chatRole === 'orchestrator' && record.taskFolderPath?.toLowerCase() === path;
    if (this.conversations.some(ownsFolder)) return true;
    for (const deletion of this.deletedConversations.values()) {
      if (deletion.phase === 'removing' && deletion.state && ownsFolder(deletion.state.conversation)) return true;
    }
    return false;
  }

  #conflictingMemoryPath(folder: string): string | undefined {
    return this.deps.projects?.list().find(project => isTaskNotePath(project.memoryPath, folder))?.memoryPath;
  }

  #validateTaskFolder(path: string): string {
    const folder = assertLinkedContentPath(path);
    const conflict = this.#conflictingMemoryPath(folder);
    if (conflict) throw new TaskNoteConflictError(conflict);
    return folder;
  }

  // Enter before any conversation persistence queue. Project writes may await metadata adoption.
  #writeTaskFolder<T>(change: () => Promise<T>): Promise<T> {
    return this.deps.projects?.writeTaskFolder(change) ?? change();
  }

  /** Commit to the calling orchestrator, never to a worker's parent or the active tab. */
  updateChatContext(id: string, change: ChatContextUpdate): Promise<void> {
    const commit = () => this.#mutateMetadata(id, conversation => {
      if (conversation.chatRole !== 'orchestrator' || conversation.isArchived) {
        throw new Error('Only the active orchestrator can change the task folder or title.');
      }
      if ('taskFolderPath' in change) {
        const taskFolderPath = this.#validateTaskFolder(change.taskFolderPath);
        const patch = conversation.taskFolderPath === taskFolderPath ? null : { taskFolderPath };
        if (!change.createTask) return patch;
        if (!this.deps.taskVault) throw new Error('Task folder creation is unavailable.');
        return createTaskFiles(this.deps.taskVault, taskFolderPath, change.createTask.signal).then(() => patch);
      }
      const title = change.title.trim();
      if (!title) throw new Error('Provide a non-empty chat title.');
      if (conversation.title === title) return null;
      if (conversation.titleGenerationStatus === 'manual') {
        throw new Error('The user chose this chat title. Keep it unchanged.');
      }
      return { title, titleGenerationStatus: 'agent' };
    });
    return 'taskFolderPath' in change ? this.#writeTaskFolder(commit) : commit();
  }

  /** Commits the generated title and status without overwriting a manual rename. */
  async completeTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void> {
    await this.#mutateMetadata(id, conversation => {
      // Either the user or the orchestrator can name the chat while its first title is pending.
      if (conversation.chatRole === 'orchestrator' && conversation.titleGenerationStatus !== 'pending') return null;
      if (conversation.title !== expectedTitle) return { titleGenerationStatus: undefined };
      return title === null
        ? { titleGenerationStatus: 'failed' }
        : {
          title: title.trim() || this.#generateDefaultTitle(),
          titleGenerationStatus: 'success',
        };
    });
  }

  /**
   * Resolves true when this update changed the list.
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
      // Fence native reads, and the reconcile check, as soon as a replacement binding is accepted.
      this.#invalidateConversation(id);
    }
    // Read at the serialized write, so a mutation queued ahead of this one is not mistaken for this change.
    let listed: ConversationMeta | null = null;
    await this.#mutateMetadata(id, (current) => {
      listed = this.#toMeta(current);
      if (safeUpdates.selectedModel && safeUpdates.selectedModel !== current.selectedModel
        && safeUpdates.selectedReasoning === undefined) {
        safeUpdates.selectedReasoning = getChatSettingsSnapshot(
          this.deps.getSettings(), current.providerId, safeUpdates.selectedModel, current,
        ).reasoning ?? undefined;
      }
      if (hasChosenTitle(current.titleGenerationStatus)) {
        delete safeUpdates.title;
        delete safeUpdates.titleGenerationStatus;
      }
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
      if (!isArchived) this.#requireAvailableOwner(conversation);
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
      if (conversation.isArchived || !shouldArchive(this.#projectView(conversation))) return null;
      didArchive = true;
      return { isArchived: true, isPinned: false };
    });
    return didArchive;
  }

  /** One project write per owner. Only the selected sessions change pins, after their group move succeeds. */
  async setPlacement(ids: string | readonly string[], placement: ConversationPlacement): Promise<void> {
    const selected = new Set(typeof ids === 'string' ? [ids] : ids);
    const moves = new Map<string, Promise<void>>();
    const failures = await settleFailures([...selected].map(async id => {
      const record = this.#getRecord(id);
      if (!record) return;
      if (placement.projectId === undefined) return this.#setPlacement(id, placement);

      const ownerId = this.#requireAvailableOwner(record).id;
      let move = moves.get(ownerId);
      if (!move) {
        move = this.#setPlacement(ownerId, selected.has(ownerId) ? placement : { projectId: placement.projectId });
        moves.set(ownerId, move);
      }
      await move;
      if (id !== ownerId && placement.isPinned !== undefined) await this.#setPlacement(id, { isPinned: placement.isPinned });
    }));
    if (failures.length) throw failures[0];
  }

  #setPlacement(id: string, placement: ConversationPlacement): Promise<void> {
    const { projectId, isPinned } = placement;
    return this.#mutateMetadata(id, (conversation) => {
      if (typeof projectId === 'string') {
        const project = this.deps.projects?.get(projectId);
        if (!project || project.isArchived) throw new Error(`Unknown project: ${projectId}`);
        if (conversation.taskFolderPath && isTaskNotePath(project.memoryPath, conversation.taskFolderPath)) {
          throw new TaskNoteConflictError(project.memoryPath);
        }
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

  /**
   * Serializes a metadata decision through persistence and committed publication.
   * `createPatch` must return a repository-owned patch; it is committed without another copy.
   * A `transcript` refreshes the provider state derived from it, against the binding this write commits.
   */
  #mutateMetadata(
    id: string,
    createPatch: (conversation: ConversationRecord) => ConversationMetadataPatch | null | Promise<ConversationMetadataPatch | null>,
    transcript?: readonly ChatMessage[],
  ): Promise<void> {
    const conversation = this.#getRecord(id);
    if (!conversation) return Promise.resolve();
    const generation = this.#getConversationGeneration(id);
    return this.#enqueuePersistence(id, async () => {
      if (!this.#canWriteConversation(conversation)) return;
      const pending = createPatch(conversation);
      const patch = pending instanceof Promise ? await pending : pending;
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
    conversations: readonly ConversationRecord[],
  ): void {
    this.modelRecovery.registerSources(conversations);
  }

  async recoverMissingSelectedModels(): Promise<Conversation[]> {
    const recovered = await this.modelRecovery.recoverMissing(this.conversations);
    return recovered.map(record => this.#snapshot(record));
  }

  /** Reconcile Linked content and any task folder in the same vault rename pass. */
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

    const rename: VaultPathRename = {
      oldPath: normalizedOldPath,
      newPath: normalizedNewPath,
      includeDescendants: options.includeDescendants ?? false,
    };
    await this.#writeTaskFolder(async () => {
      this.vaultPathRenames.push(rename);
      const changed = this.conversations.filter(conversation => (
        this.#reconcileVaultPaths(conversation, this.vaultPathRenames.length - 1)
      ));
      await this.persistConversations(changed);
    });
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
   * Check a prospective session without claiming its binding. Hydration reuses the recovery
   * result even when no model was found. If admission fails, the next reader can retry.
   * Run admission outside the persistence queue so it can write to the same conversation.
   */
  async withRecoveredModel<T>(id: string, accept: (summary: ConversationSummary | null) => Promise<T>): Promise<T> {
    const record = await this.#ensureReconciledRecord(id);
    if (!record) return accept(null);
    try {
      return await accept(this.getSummary(id));
    } catch (error) {
      this.modelRecovery.forgetUnresolved(id);
      throw error;
    }
  }

  /**
   * Recovers the model without reading history, for readers of the binding. A kept check is not repeated until the
   * binding changes.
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
   * copy: the caller owns the returned messages. Only a load `forSession` keeps its reconcile check for later
   * binding reads; another reader's check, and a model it could not recover, are not reused.
   */
  async loadHistory(id: string, options: { forSession?: boolean } = {}): Promise<Conversation | null> {
    const generation = this.#getConversationGeneration(id);
    let load = this.historyLoads.get(id);
    const joined = load?.generation === generation;
    if (!load || !joined) {
      load = { generation, promise: this.#loadHistory(id), forSession: false };
      this.historyLoads.set(id, load);
    }
    if (options.forSession) load.forSession = true;
    try {
      const loaded = await load.promise;
      if (!loaded || this.#getRecord(id) !== loaded.record) return null;
      if (load.forSession) this.#keepReconciled(id, generation);
      // Callers joining a load get their own copy; the transcript is otherwise handed over as read.
      return this.#snapshotWith(loaded.record, joined ? structuredClone(loaded.messages) : loaded.messages);
    } finally {
      if (this.historyLoads.get(id) === load) this.historyLoads.delete(id);
      if (!options.forSession) this.modelRecovery.forgetUnresolved(id);
    }
  }

  async #loadHistory(id: string): Promise<{ record: ConversationRecord; messages: ChatMessage[] } | null> {
    const record = await this.#ensureReconciledRecord(id);
    if (!record) return null;
    const generation = this.#getConversationGeneration(id);
    const messages = await this.#hydrateProviderHistory(record);
    return messages && this.#isConversationCurrent(record, generation) ? { record, messages } : null;
  }

  async #ensureReconciledRecord(id: string): Promise<ConversationRecord | null> {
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

  #pendingCheck(id: string): Promise<ConversationRecord | null> | undefined {
    const check = this.bindingChecks.get(id);
    return check?.phase === 'checking' ? check.promise : undefined;
  }

  async #recoverReconciledModel(
    conversation: ConversationRecord,
    generation: number,
  ): Promise<ConversationRecord | null> {
    await this.modelRecovery.ensureSelectedModel(conversation);
    return this.#isConversationCurrent(conversation, generation)
      ? conversation
      : null;
  }

  async #reconcileConversation(
    id: string,
    generation: number,
  ): Promise<ConversationRecord | null> {
    const conversation = this.#getRecord(id);
    if (!conversation) {
      return null;
    }

    if (!this.#isConversationCurrent(conversation, generation)) return null;
    // Callers that keep the check publish it; a transient reader's check is not reused.
    return this.#recoverReconciledModel(conversation, generation);
  }

  /** Cold loads only need the direct owner, even if the worker's immediate parent is gone. */
  missingOrchestrators(ids: readonly string[]): string[] {
    const missing = new Set<string>();
    for (const id of ids) {
      const ownerId = this.#getRecord(id)?.orchestratorId;
      if (ownerId && !this.hasResolvedMetadata(ownerId)) missing.add(ownerId);
    }
    return [...missing];
  }

  /** A successful read or a confirmed deletion resolves an ID. An unreadable file stays pending. */
  hasResolvedMetadata(id: string): boolean {
    return this.recordsById.has(id) || this.deletedConversations.has(id);
  }

  recordAbsentMetadata(id: string): boolean {
    if (this.hasResolvedMetadata(id)) return false;
    this.recordsById.set(id, 'absent');
    return true;
  }

  #membership(record: ConversationRecord): Membership {
    if (record.chatRole === 'orchestrator') return { phase: 'member', role: 'orchestrator', owner: record };
    const id = record.orchestratorId;
    if (record.chatRole !== 'worker' || !id) return { phase: 'ordinary' };
    const deletion = this.deletedConversations.get(id);
    if (deletion?.phase === 'removing' && deletion.state) {
      return { phase: 'removing', role: 'worker', owner: deletion.state.conversation };
    }
    const owner = this.recordsById.get(id);
    if (deletion || owner === 'absent') return { phase: 'ordinary' };
    if (!owner) return { phase: 'pending' };
    return owner.chatRole === 'orchestrator' ? { phase: 'member', role: 'worker', owner } : { phase: 'ordinary' };
  }

  /** One effective context for summaries, lists and snapshots. Durable worker identity stays on the raw record. */
  #context(record: ConversationRecord): ConversationContext {
    const membership = this.#membership(record);
    switch (membership.phase) {
      case 'member':
      case 'removing': {
        const { owner } = membership;
        return {
          chatMembership: {
            phase: 'ready', role: membership.role, orchestratorId: owner.id,
            ...(owner.taskFolderPath && { taskFolderPath: owner.taskFolderPath }),
          },
          ...(owner.projectId && { projectId: owner.projectId }),
        };
      }
      case 'pending': return { chatMembership: { phase: 'pending', role: 'worker' } };
      case 'ordinary': return record.projectId ? { projectId: record.projectId } : {};
    }
  }

  #projectView(record: ConversationRecord): Conversation {
    if (!record.chatRole) return record;
    // Early experimental drafts could store a primary path. Leave it on disk, out of the chat's effective context.
    const {
      chatRole: _role, orchestratorId: _id, taskFolderPath: _folder, projectId: _project, linkedContentPath: _link, ...rest
    } = record;
    return { ...rest, ...this.#context(record) };
  }

  #requireAvailableOwner(record: ConversationRecord): ConversationRecord {
    const membership = this.#membership(record);
    switch (membership.phase) {
      case 'member': return membership.owner;
      case 'ordinary': return record;
      case 'pending':
      case 'removing': throw new Error('The chat’s orchestrator is unavailable.');
    }
  }

  listChatParticipants(
    callerId: string,
    path: string | undefined,
    isRunning: (id: string) => boolean,
  ): ChatParticipants {
    const caller = this.#getRecord(callerId);
    const membership = caller && this.#membership(caller);
    if (membership?.phase !== 'member') throw new Error('The chat’s orchestrator is unavailable.');

    // A lookup can target a different folder without changing the caller's own group.
    const folder = path ?? membership.owner.taskFolderPath;
    const participants: ChatParticipant[] = [];
    // Workers can precede their orchestrator in the list. Group by the resolved owner.
    const activity = new Map<ConversationRecord, { lastActivityAt: number; running: boolean }>();
    for (const record of this.conversations) {
      if (!record.chatRole) continue;
      const member = this.#membership(record);
      if (member.phase !== 'member') continue;
      if (member.owner === membership.owner) {
        participants.push({
          sessionId: record.id, title: record.title, provider: record.providerId, role: member.role,
          ...(member.role === 'worker' && record.origin && { parentSessionId: record.origin.conversationId }),
          ...(record.id === callerId && { self: true }),
          ...(record.isArchived && { archived: true }),
        });
      } else if (folder && member.owner.taskFolderPath === folder) {
        const group = activity.get(member.owner) ?? { lastActivityAt: record.lastActivityAt, running: false };
        group.lastActivityAt = Math.max(group.lastActivityAt, record.lastActivityAt);
        group.running ||= isRunning(record.id);
        activity.set(member.owner, group);
      }
    }
    const relatedChats: RelatedChat[] = [];
    for (const [owner, group] of activity) {
      relatedChats.push({
        sessionId: owner.id, title: owner.title, provider: owner.providerId,
        lastActivityAt: new Date(group.lastActivityAt).toISOString(), running: group.running,
        ...(owner.isArchived && { archived: true }),
      });
    }
    return { folderPath: folder ?? null, participants, relatedChats };
  }

  getSummary(id: string): ConversationSummary | null {
    const record = this.#getRecord(id);
    if (!record) return null;
    const context = this.#context(record);
    return {
      id: record.id, providerId: record.providerId, title: record.title,
      titleGenerationStatus: record.titleGenerationStatus,
      selectedModel: record.selectedModel,
      selectedReasoning: record.selectedReasoning,
      selectedPermissionMode: record.selectedPermissionMode,
      selectedServiceTier: record.selectedServiceTier,
      isPinned: record.isPinned,
      ...(record.isArchived ? { isArchived: true } : {}),
      ...(record.profileId ? { profileId: record.profileId } : {}),
      ...context,
      ...(context.chatMembership?.role === 'worker' && record.origin ? { parentSessionId: record.origin.conversationId } : {}),
      ...(record.usage ? { usage: { model: record.usage.model } } : {}),
    };
  }

  /**
   * A detached metadata projection, fenced like every snapshot; mutation authority stays inside the repository.
   * History is read through `loadHistory`.
   */
  getMetadataSync(id: string): ConversationMetadataSnapshot | null {
    const record = this.#getRecord(id);
    return record ? this.#metadataSnapshot(record) : null;
  }

  #metadataSnapshot(record: ConversationRecord, view: 'stored' | 'effective' = 'effective'): ConversationMetadataSnapshot {
    const { messages: _messages, ...metadata } = view === 'stored' ? record : this.#projectView(record);
    const snapshot = structuredClone(metadata);
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  /** A snapshot carrying history the caller owns instead of a copy of the record's. */
  #snapshotWith(record: ConversationRecord, messages: ChatMessage[]): Conversation {
    const { messages: _messages, ...metadata } = this.#projectView(record);
    const snapshot: Conversation = { ...structuredClone(metadata), messages };
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  #snapshot(record: ConversationRecord): Conversation {
    const snapshot = structuredClone(this.#projectView(record));
    this.snapshots.set(snapshot, { record, generation: this.#getConversationGeneration(record.id) });
    return snapshot;
  }

  isCurrentSnapshot(snapshot: ConversationMetadataSnapshot): boolean {
    return this.#resolveSnapshot(snapshot) !== null;
  }

  #resolveSnapshot(snapshot: ConversationMetadataSnapshot): ConversationRecord | null {
    const current = this.#getRecord(snapshot.id);
    return current && current === (this.snapshots.get(snapshot)?.record ?? snapshot) ? current : null;
  }

  #getRecord(id: string): ConversationRecord | null {
    const record = this.recordsById.get(id);
    return typeof record === 'object' ? record : null;
  }

  list(): ConversationMeta[] {
    return this.conversations.map(conversation => this.#toMeta(conversation));
  }

  /** The listed conversations that match, copying only those. */
  find(matches: (conversation: ConversationMatchFields) => boolean): ConversationMeta[] {
    return this.conversations.filter(matches).map(conversation => this.#toMeta(conversation));
  }

  #toMeta(record: ConversationRecord): ConversationMeta {
    const conversation = this.#projectView(record);
    return {
      id: conversation.id,
      providerId: conversation.providerId,
      selectedModel: conversation.selectedModel,
      title: conversation.title,
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      linkedContentPath: conversation.linkedContentPath,
      profileId: conversation.profileId,
      ...(conversation.projectId && { projectId: conversation.projectId }),
      ...(conversation.chatMembership && { chatMembership: conversation.chatMembership }),
      ...(conversation.origin ? { origin: { ...conversation.origin } } : {}),
      isPinned: conversation.isPinned,
      isArchived: conversation.isArchived,
      titleGenerationStatus: conversation.titleGenerationStatus,
      isLegacySession: this.#isLegacyMetadataTarget(conversation.id),
      hasSessionReference: Boolean(conversation.sessionId),
    };
  }

  isSelectedModelPublicationSafe(conversation: ConversationRecord): boolean {
    return this.modelRecovery.isPublicationSafe(conversation);
  }

  async reconcileSelectedModels(providerId: ProviderId): Promise<Conversation[]> {
    const changed = await this.modelRecovery.reconcileProvider(this.conversations, providerId);
    return changed.map(record => this.#snapshot(record));
  }

  /** Replays only the renames that happened since this conversation was read. */
  #reconcileVaultPaths(conversation: MutableVaultPaths, appliedRenames = 0): boolean {
    let changed = false;
    for (const key of ['linkedContentPath', 'taskFolderPath'] as const) {
      const original = conversation[key];
      if (original === undefined) continue;
      let path = normalizeLinkedContentPath(original);
      for (let index = appliedRenames; path && index < this.vaultPathRenames.length; index++) {
        const { oldPath, newPath, includeDescendants } = this.vaultPathRenames[index];
        path = rewriteVaultPathAfterRename(path, oldPath, newPath, includeDescendants) ?? path;
      }
      // A registration arriving through sync can already conflict, even without a local rename.
      if (key === 'taskFolderPath' && path) {
        const conflict = this.#conflictingMemoryPath(path);
        if (conflict) {
          // Release only the registration, leaving all files in place.
          path = null;
          this.deps.onTaskFolderConflict?.(conflict);
        }
      }
      if (path === original) continue;
      if (path) conversation[key] = path;
      else delete conversation[key];
      changed = true;
    }
    return changed;
  }

  /** The record's history; null when superseded. */
  async #hydrateProviderHistory(
    conversation: ConversationRecord,
  ): Promise<ChatMessage[] | null> {
    const vaultPath = this.deps.getVaultPath();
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
    return outcome.current ? messages : null;
  }

  /** History a record arrives with is a seed: no session has saved it, and the record keeps none. */
  #adoptSeed(conversation: ConversationRecord): void {
    if (conversation.messages.length === 0) return;
    this.historySeeds.set(conversation.id, conversation.messages);
    this.#keepReconciled(conversation.id);
    this.#adoptTranscriptState(conversation, conversation.messages);
    conversation.messages = [];
  }

  /** Keeps transcript-derived provider state current, since the record keeps no session's transcript. */
  #adoptTranscriptState(conversation: ConversationRecord, messages: readonly ChatMessage[]): void {
    conversation.providerState = structuredClone(this.#deriveTranscriptState(conversation, messages));
  }

  /** Provider state with what the provider derives from `messages`; the result may share their objects. */
  #deriveTranscriptState(
    conversation: ConversationRecord,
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
    conversation: ConversationRecord,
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

  private save(conversation: ConversationRecord): Promise<void> {
    return this.#enqueuePersistence(conversation.id, async () => {
      // A queued save precedes removal on this queue. Flush it even if deletion has begun,
      // so a failed removal leaves the retained record and its file in sync.
      if (!this.#isConversationRetained(conversation)) return;
      await this.#writeMetadata(conversation);
    });
  }

  /** A committed write also belongs in the projection retained for deletion rollback. */
  #isConversationRetained(conversation: ConversationRecord): boolean {
    return this.#getRecord(conversation.id) === conversation
      || this.#deletionState(conversation.id)?.conversation === conversation;
  }

  /** The projection retained while a deletion's metadata removal is in flight. */
  #deletionState(id: string): ConversationDeletionState | null {
    const deletion = this.deletedConversations.get(id);
    return deletion?.phase === 'removing' ? deletion.state : null;
  }

  #canWriteConversation(
    conversation: ConversationRecord,
  ): boolean {
    return (
      this.#getRecord(conversation.id) === conversation
      && !this.deletedConversations.has(conversation.id)
    );
  }

  #writeMetadata(conversation: ConversationRecord): Promise<void> {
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

  private toSessionMetadata(conversation: ConversationRecord): SessionMetadata {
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
      selectedReasoning: conversation.selectedReasoning,
      selectedPermissionMode: conversation.selectedPermissionMode,
      selectedServiceTier: conversation.selectedServiceTier,
      providerState:
        providerState && Object.keys(providerState).length > 0
          ? providerState
          : undefined,
      ...(modelRecoverySource ? { modelRecoverySource } : {}),
      linkedContentPath,
      projectId: conversation.projectId,
      profileId: conversation.profileId,
      ...(conversation.chatRole ? { collaborationRole: conversation.chatRole } : {}),
      ...(conversation.orchestratorId ? { orchestratorId: conversation.orchestratorId } : {}),
      ...(conversation.taskFolderPath ? { taskFolderPath: conversation.taskFolderPath } : {}),
      ...(conversation.origin ? { origin: { ...conversation.origin } } : {}),
      isPinned: conversation.isPinned,
      isArchived: conversation.isArchived,
      usage: conversation.usage,
      resumeAtMessageId: conversation.resumeAtMessageId,
    };
  }

  /**
   * Runs after the durable removal leaves the persistence queue: feature cleanup can await
   * session work that writes or releases this record through the same queue. `delete()`
   * joins concurrent callers, so one cleanup runs at a time.
   */
  async #finalizeDeletedConversation(id: string): Promise<void> {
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
    conversation: ConversationRecord,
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
