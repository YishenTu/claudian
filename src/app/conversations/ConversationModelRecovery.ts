import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import {
  getConversationModelPersistenceTarget,
  resolveConversationModel,
} from '@/core/providers/conversationModel';
import type { ProviderConversationHistoryService, ProviderId } from '@/core/providers/types';
import type { Conversation, ConversationModelRecoverySource } from '@/core/types';
import { mapWithConcurrency } from '@/utils/concurrency';
import { trimmedString } from '@/utils/plainData';

import type { ConversationProviderCatalog, ConversationRecordFence } from './ConversationRecordFence';

type HistoricalModelRecoveryResult =
  | 'recovered'
  | 'superseded'
  | 'unresolved';

type HistoricalModelRecovery = NonNullable<
  ProviderConversationHistoryService['recoverConversationModelSelection']
>;

const HISTORICAL_MODEL_RECOVERY_CONCURRENCY = 2;

export function cloneModelRecoverySource(
  source: ConversationModelRecoverySource,
): ConversationModelRecoverySource {
  return {
    sessionId: source.sessionId,
    ...(source.providerState
      ? { providerState: { ...source.providerState } }
      : {}),
    ...(source.resumeAtMessageId
      ? { resumeAtMessageId: source.resumeAtMessageId }
      : {}),
  };
}

function getModelRecoverySource(
  conversation: Conversation,
): ConversationModelRecoverySource | null {
  if (conversation.modelRecoverySource) {
    return conversation.modelRecoverySource;
  }
  if (
    conversation.sessionId === null
    && !conversation.providerState
    && !conversation.resumeAtMessageId
  ) {
    return null;
  }
  return {
    sessionId: conversation.sessionId,
    ...(conversation.providerState
      ? { providerState: { ...conversation.providerState } }
      : {}),
    ...(conversation.resumeAtMessageId
      ? { resumeAtMessageId: conversation.resumeAtMessageId }
      : {}),
  };
}

function applyModelRecoverySource(
  conversation: Conversation,
  source: ConversationModelRecoverySource,
): Conversation {
  return {
    ...conversation,
    sessionId: source.sessionId,
    providerState: source.providerState,
    resumeAtMessageId: source.resumeAtMessageId,
  };
}

/**
 * Owns historical model recovery and selected-model availability reconciliation
 * for repository records. Every write goes through the repository fence, so
 * recovery is best-effort and never overwrites a newer explicit selection.
 */
export class ConversationModelRecovery {
  private readonly recoveries = new Map<string,
    | { phase: 'pending'; promise: Promise<HistoricalModelRecoveryResult> }
    | { phase: 'settled'; result: HistoricalModelRecoveryResult }
  >();
  // The original source survives an unresolved attempt so a later read can retry it.
  private readonly recoverySources = new Map<string, Conversation>();
  private readonly selectedModelMutationVersions = new WeakMap<Conversation, number>();

  constructor(
    private readonly fence: ConversationRecordFence,
    private readonly providers: ConversationProviderCatalog,
  ) {}

  clear(): void {
    this.recoveries.clear();
    this.recoverySources.clear();
  }

  /** Drops recovery state captured for a superseded generation. */
  forget(id: string): void {
    this.recoveries.delete(id);
    this.recoverySources.delete(id);
  }

  /**
   * Lets a later reader retry a recovery that found no model, such as one made while native history was unavailable;
   * the recovery source stays registered.
   */
  forgetUnresolved(id: string): void {
    const recovery = this.recoveries.get(id);
    if (recovery?.phase === 'settled' && recovery.result === 'unresolved') this.recoveries.delete(id);
  }

  hasPendingRecovery(id: string): boolean {
    return this.recoverySources.has(id) || this.recoveries.has(id);
  }

  registerSources(conversations: readonly Conversation[]): void {
    for (const source of conversations) {
      const target = this.fence.getRecord(source.id);
      if (
        !target
        || trimmedString(target.selectedModel)
        || trimmedString(source.selectedModel)
        || this.recoverySources.has(source.id)
      ) {
        continue;
      }
      const recoverySource = getModelRecoverySource(source)
        ?? getModelRecoverySource(target);
      if (!recoverySource) continue;

      target.modelRecoverySource ??= recoverySource;
      this.recoverySources.set(
        source.id,
        applyModelRecoverySource(source, recoverySource),
      );
    }
  }

  /** Resolves the records whose model was recovered and is still current. */
  async recoverMissing(conversations: readonly Conversation[]): Promise<Conversation[]> {
    const candidates = conversations.filter(conversation => (
      !trimmedString(conversation.selectedModel)
    ));
    const recovered = await mapWithConcurrency(
      candidates,
      async (conversation): Promise<Conversation | null> => {
        const recovery = this.#recover(conversation);
        if (!recovery) return null;
        const result = await recovery;
        return result === 'recovered' && this.fence.getRecord(conversation.id) === conversation
          ? conversation
          : null;
      },
      HISTORICAL_MODEL_RECOVERY_CONCURRENCY,
    );
    return recovered.filter(
      (conversation): conversation is Conversation => conversation !== null,
    );
  }

  /** Resolves the records of this provider whose selected model changed. */
  async reconcileProvider(
    conversations: readonly Conversation[],
    providerId: ProviderId,
  ): Promise<Conversation[]> {
    const changed: Conversation[] = [];
    for (const conversation of conversations) {
      if (
        conversation.providerId !== providerId
        || !trimmedString(conversation.selectedModel)
      ) {
        continue;
      }

      const previousModel = conversation.selectedModel;
      await this.ensureSelectedModel(conversation);
      if (conversation.selectedModel !== previousModel) {
        changed.push(conversation);
      }
    }
    return changed;
  }

  isPublicationSafe(conversation: Conversation): boolean {
    const storedModel = trimmedString(conversation.selectedModel);
    if (
      !storedModel
      || !this.providers.getRegisteredProviderIds().includes(conversation.providerId)
    ) {
      return true;
    }

    const resolved = resolveConversationModel(
      this.fence.getSettings(),
      conversation.providerId,
      conversation,
    );
    const modelToPersist = getConversationModelPersistenceTarget(resolved);
    return !(
      resolved.shouldPersist
      && modelToPersist
      && modelToPersist !== storedModel
    );
  }

  /** Explicit intent supersedes pending automatic model recovery immediately. */
  markSelectedModelMutation(conversation: Conversation): number {
    const nextVersion = this.#getSelectedModelMutationVersion(conversation) + 1;
    this.selectedModelMutationVersions.set(conversation, nextVersion);
    return nextVersion;
  }

  async ensureSelectedModel(
    conversation: Conversation,
  ): Promise<void> {
    const mutationVersion = this.#getSelectedModelMutationVersion(conversation);
    let recoveryResult: HistoricalModelRecoveryResult | 'unsupported' = 'unsupported';
    if (!trimmedString(conversation.selectedModel)) {
      const recovery = this.#recover(conversation);
      if (recovery) recoveryResult = await recovery;
    }
    const resolved = resolveConversationModel(
      this.fence.getSettings(),
      conversation.providerId,
      conversation,
    );
    const modelToPersist = getConversationModelPersistenceTarget(resolved);
    if (
      recoveryResult === 'unresolved' && resolved.source === 'usage'
    ) {
      return;
    }
    if (
      !resolved.shouldPersist
      || !modelToPersist
      || conversation.selectedModel === modelToPersist
    ) {
      return;
    }

    if (this.#getSelectedModelMutationVersion(conversation) !== mutationVersion) return;
    await this.#persistSelectedModelBeforePublish(conversation, modelToPersist);
  }

  /** Persists availability reconciliation for a metadata shell before it is adopted. */
  async reconcileIncoming(conversation: Conversation): Promise<void> {
    if (
      !trimmedString(conversation.selectedModel)
    ) {
      return;
    }

    const resolved = resolveConversationModel(
      this.fence.getSettings(),
      conversation.providerId,
      conversation,
    );
    const modelToPersist = getConversationModelPersistenceTarget(resolved);
    if (
      !resolved.shouldPersist
      || !modelToPersist
      || conversation.selectedModel === modelToPersist
    ) {
      return;
    }

    const selection = this.#resolvedSelection(conversation, modelToPersist);
    const didPersist = await this.fence.enqueuePersistence(conversation.id, async () => {
      if (!this.fence.canAdopt(conversation.id)) {
        return false;
      }
      await this.fence.writeMetadata({ ...conversation, ...selection });
      return true;
    });
    if (didPersist && !this.fence.getRecord(conversation.id)) {
      Object.assign(conversation, selection);
    }
  }

  #resolvedSelection(conversation: Conversation, selectedModel: string) {
    // Recovery fills missing choices. Canonicalizing an alias keeps the same model's explicit effort.
    const selectedReasoning = conversation.selectedReasoning ?? getChatSettingsSnapshot(
      this.fence.getSettings(), conversation.providerId, selectedModel,
    ).reasoning ?? undefined;
    return { selectedModel, selectedReasoning };
  }

  #recover(
    conversation: Conversation,
  ): Promise<HistoricalModelRecoveryResult> | null {
    if (trimmedString(conversation.selectedModel)) {
      return null;
    }

    const existing = this.recoveries.get(conversation.id);
    if (existing) return existing.phase === 'pending' ? existing.promise : Promise.resolve(existing.result);

    const recoverySource = this.recoverySources.get(conversation.id)
      ?? (conversation.modelRecoverySource
        ? applyModelRecoverySource(conversation, conversation.modelRecoverySource)
        : conversation);
    let recoverModelSelection: HistoricalModelRecovery | undefined;
    try {
      const historyService = this.providers.getConversationHistoryService(
        recoverySource.providerId,
      );
      if (historyService.hasConversationModelRecoverySource?.(recoverySource) === false) {
        return null;
      }
      recoverModelSelection = historyService.recoverConversationModelSelection
        ?.bind(historyService);
    } catch {
      return null;
    }
    if (!recoverModelSelection) return null;

    const generation = this.fence.getGeneration(conversation.id);
    const recovery = this.#runRecovery(
      conversation,
      generation,
      recoverModelSelection,
      recoverySource,
    );
    this.recoveries.set(conversation.id, { phase: 'pending', promise: recovery });
    void recovery.then(result => {
      const attempt = this.recoveries.get(conversation.id);
      if (attempt?.phase === 'pending' && attempt.promise === recovery) {
        this.recoveries.set(conversation.id, { phase: 'settled', result });
      }
    });
    return recovery;
  }

  async #runRecovery(
    conversation: Conversation,
    generation: number,
    recoverModelSelection: HistoricalModelRecovery,
    recoverySource: Conversation,
  ): Promise<HistoricalModelRecoveryResult> {
    const mutationVersion = this.#getSelectedModelMutationVersion(conversation);
    let selectedModel: string | null;
    try {
      const vaultPath = this.fence.getVaultPath();
      selectedModel = (await recoverModelSelection(
        structuredClone(recoverySource),
        vaultPath,
        this.fence.getHistoryPathContext(recoverySource.providerId, vaultPath),
      ))?.trim() || null;
    } catch {
      return 'unresolved';
    }
    if (!selectedModel) return 'unresolved';
    if (
      !this.fence.isCurrent(conversation, generation)
      || this.#getSelectedModelMutationVersion(conversation) !== mutationVersion
      || trimmedString(conversation.selectedModel)
    ) {
      return 'superseded';
    }

    const resolvedRecoveredModel = resolveConversationModel(
      this.fence.getSettings(),
      conversation.providerId,
      { ...conversation, selectedModel },
    );
    const recoveredModelToPersist = getConversationModelPersistenceTarget(
      resolvedRecoveredModel,
    );
    selectedModel = recoveredModelToPersist || selectedModel;

    let didPersist: boolean;
    try {
      didPersist = await this.#persistSelectedModelBeforePublish(
        conversation,
        selectedModel,
        true,
      );
    } catch {
      return 'unresolved';
    }
    if (
      didPersist
      &&
      this.fence.isCurrent(conversation, generation)
      && conversation.selectedModel === selectedModel
    ) {
      this.recoverySources.delete(conversation.id);
      return 'recovered';
    }
    return 'superseded';
  }

  async #persistSelectedModelBeforePublish(
    conversation: Conversation,
    selectedModel: string,
    clearRecoverySource = false,
  ): Promise<boolean> {
    const previousSelectedModel = conversation.selectedModel;
    const selectedModelMutationVersion = this.markSelectedModelMutation(conversation);
    return this.fence.enqueuePersistence(conversation.id, async () => {
      if (
        this.#getSelectedModelMutationVersion(conversation) !== selectedModelMutationVersion
        || !this.fence.canWrite(conversation)
        || conversation.selectedModel !== previousSelectedModel
      ) {
        return false;
      }
      const selection = this.#resolvedSelection(conversation, selectedModel);
      const snapshot = {
        ...conversation,
        ...selection,
        ...(clearRecoverySource ? { modelRecoverySource: undefined } : {}),
      };
      await this.fence.writeMetadata(snapshot);
      if (!this.fence.isRetained(conversation)) return false;
      // Publish inside the same queue slot; a later explicit intent commits next.
      Object.assign(conversation, selection);
      if (clearRecoverySource) {
        conversation.modelRecoverySource = undefined;
      }
      return true;
    });
  }

  #getSelectedModelMutationVersion(conversation: Conversation): number {
    return this.selectedModelMutationVersions.get(conversation) ?? 0;
  }
}
