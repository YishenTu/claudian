import '@/providers';

import type { Mocked } from 'vitest';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import type { ConversationPersistence } from '@/app/storage/ConversationPersistenceStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { Conversation, SubagentInfo } from '@/core/types';

const historyService = ProviderRegistry.getConversationHistoryService('claude');
const modelPolicy = ProviderRegistry.getModelPolicy('claude');

/** The repository's metadata projection of a conversation: records keep no history. */
const metadataOf = ({ messages: _messages, ...metadata }: Conversation) => metadata;

function createConversation(id = 'conversation-1'): Conversation {
  return {
    id,
    providerId: 'claude',
    title: 'Conversation',
    createdAt: 1,
    lastActivityAt: 1,
    sessionId: 'session-1',
    messages: [],
  };
}

function createRepository(
  conversation = createConversation(),
) {
  const persistence: Mocked<ConversationPersistence> = {
    metadataReader: {
      revalidate: vi.fn().mockResolvedValue([]),
      load: vi.fn().mockResolvedValue(null),
      scan: vi.fn().mockResolvedValue({
        records: [],
        complete: true,
        invalidMetadataCount: 0,
      }),
      loadMetadata: vi.fn().mockResolvedValue(null),
      scanMetadata: vi.fn().mockResolvedValue({
        metadata: [],
        complete: true,
        invalidMetadataCount: 0,
      }),
      listMetadata: vi.fn().mockResolvedValue([]),
    },
    saveMetadata: vi.fn().mockResolvedValue(undefined),
    deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
    assignMetadataToDevice: vi.fn().mockResolvedValue(undefined),
  };
  const onConversationDeleted = vi.fn<(...args: [string]) => Promise<void>>().mockResolvedValue(undefined);
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => ({}),
    getVaultPath: () => '/vault',
    persistence,
    onConversationDeleted,
  });
  repository.replaceAll([conversation]);
  return { repository, persistence, onConversationDeleted };
}

describe('ConversationRepository hydration', () => {
  beforeEach(() => {
    // Exercise repository fallback persistence against a provider that opts into fallback.
    // Claude's preservation policy has a separate regression below.
    const getConfig = ProviderRegistry.getModelPolicy.bind(ProviderRegistry);
    vi.spyOn(ProviderRegistry, 'getModelPolicy').mockImplementation(id => {
      const config = getConfig(id);
      return id === 'claude' ? {
        ...config,
        preserveUnavailableModelSelection: false,
        getModelOptions: () => ['haiku', 'sonnet', 'opus', 'fable'].map(value => ({ value, label: value })),
        getDefaultModel: () => 'opus',
      } : config;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns cached metadata without hydrating provider history', () => {
    const hydrateConversationHistory = vi.fn();
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const conversation = createConversation();
    const { repository } = createRepository(conversation);

    expect(repository.getMetadataSync(conversation.id)).toEqual(metadataOf(conversation));
    expect(hydrateConversationHistory).not.toHaveBeenCalled();
  });

  it('projects Linked content into lightweight conversation metadata', () => {
    const conversation: Conversation = {
      ...createConversation(),
      linkedContentPath: 'Notes/Architecture.md',
    };
    conversation.selectedModel = 'claude-sonnet-4-5';
    const { repository } = createRepository(conversation);

    expect(repository.list()[0]).toMatchObject({
      linkedContentPath: 'Notes/Architecture.md',
      selectedModel: 'claude-sonnet-4-5',
    });
  });

  it('recovers and persists only missing historical model selections', async () => {
    const missing = createConversation('missing-model');
    const existing = createConversation('existing-model');
    existing.selectedModel = 'claude-code/current-model';
    const recoverConversationModelSelection = vi.fn(async (conversation: Conversation) => (
      conversation.id === missing.id ? 'opus' : null
    ));
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn(),
      recoverConversationModelSelection,
    });
    const { repository, persistence } = createRepository(missing);
    repository.replaceAll([missing, existing]);

    await expect(repository.recoverMissingSelectedModels()).resolves.toMatchObject([{ id: missing.id }]);

    expect(recoverConversationModelSelection).toHaveBeenCalledTimes(1);
    expect(recoverConversationModelSelection).toHaveBeenCalledWith(
      missing,
      '/vault',
      expect.any(Object),
    );
    expect(repository.getMetadataSync(missing.id)!.selectedModel).toBe('opus');
    expect(repository.getMetadataSync(existing.id)!.selectedModel).toBe('claude-code/current-model');
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: missing.id,
      selectedModel: 'opus',
    }));
  });

  it('persists the historically recovered model even when unavailable', async () => {
    const conversation = createConversation('retired-recovered-model');
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      recoverConversationModelSelection: vi.fn()
        .mockResolvedValue('claude-code/retired-native-model'),
    });
    const { repository, persistence } = createRepository(conversation);

    await expect(repository.recoverMissingSelectedModels()).resolves.toMatchObject([{ id: conversation.id }]);

    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('claude-code/retired-native-model');
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      selectedModel: 'claude-code/retired-native-model',
    }));
  });

  it('continues recovery when historical metadata references an unavailable provider', async () => {
    const unavailable = createConversation('unavailable-provider');
    unavailable.providerId = 'removed-provider';
    const recoverable = createConversation('recoverable-provider');
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService')
      .mockImplementation((providerId) => {
        if (providerId === unavailable.providerId) {
          throw new Error('Provider is no longer registered');
        }
        return {
          ...historyService,
          recoverConversationModelSelection: vi.fn()
            .mockResolvedValue('opus'),
        };
      });
    const { repository } = createRepository(unavailable);
    repository.replaceAll([unavailable, recoverable]);

    await expect(repository.recoverMissingSelectedModels())
      .resolves.toMatchObject([{ id: recoverable.id }]);
    expect(repository.getMetadataSync(unavailable.id)!.selectedModel).toBeUndefined();
    expect(repository.getMetadataSync(recoverable.id)!.selectedModel).toBe('opus');
  });

  it('isolates malformed persisted model metadata during recovery', async () => {
    const malformed = createConversation('malformed-model');
    (malformed as unknown as { selectedModel: unknown }).selectedModel = 42;
    const recoverable = createConversation('valid-missing-model');
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      recoverConversationModelSelection: vi.fn().mockResolvedValue('opus'),
    });
    const { repository } = createRepository(malformed);
    repository.replaceAll([malformed, recoverable]);

    await expect(repository.recoverMissingSelectedModels())
      .resolves.toMatchObject([{ id: malformed.id }, { id: recoverable.id }]);
    expect(repository.getMetadataSync(malformed.id)!.selectedModel).toBe('opus');
    expect(repository.getMetadataSync(recoverable.id)!.selectedModel).toBe('opus');
  });

  it('recovers from preserved metadata after live session state is invalidated', async () => {
    const recoverySource = createConversation('invalidated-session');
    recoverySource.providerId = 'codex';
    recoverySource.providerState = { threadId: 'thread-before-invalidation' };
    recoverySource.sessionId = 'thread-before-invalidation';
    const invalidated = {
      ...recoverySource,
      providerState: undefined,
      sessionId: null,
    };
    const recoverConversationModelSelection = vi.fn().mockResolvedValue(
      'openai-codex/gpt-5.5',
    );
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      hasConversationModelRecoverySource: (conversation: Conversation) => (
        conversation.sessionId === 'thread-before-invalidation'
      ),
      recoverConversationModelSelection,
    });
    const { repository } = createRepository(invalidated);

    repository['registerHistoricalModelRecoverySources']([recoverySource]);

    await expect(repository.recoverMissingSelectedModels()).resolves.toMatchObject([{ id: invalidated.id }]);
    expect(recoverConversationModelSelection).toHaveBeenCalledWith(
      recoverySource,
      '/vault',
      expect.any(Object),
    );
    expect(repository.getMetadataSync(invalidated.id)!.selectedModel).toBe('openai-codex/gpt-5.5');
  });

  it('persists unresolved recovery locators for retry after restart', async () => {
    const recoverySource = createConversation('retry-after-restart');
    recoverySource.providerId = 'codex';
    recoverySource.sessionId = 'thread-before-invalidation';
    recoverySource.providerState = { threadId: 'thread-before-invalidation' };
    const invalidated: Conversation = {
      ...recoverySource,
      sessionId: null,
      providerState: undefined,
    };
    const recoverConversationModelSelection = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('openai-codex/gpt-5.5');
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      hasConversationModelRecoverySource: (conversation: Conversation) => (
        conversation.sessionId === 'thread-before-invalidation'
      ),
      recoverConversationModelSelection,
    });
    const firstRun = createRepository(invalidated);

    firstRun.repository.registerHistoricalModelRecoverySources([recoverySource]);
    await expect(firstRun.repository.recoverMissingSelectedModels()).resolves.toEqual([]);
    await firstRun.repository.persistConversations([firstRun.repository.getMetadataSync(invalidated.id)!]);

    const persisted = firstRun.persistence.saveMetadata.mock.calls.at(-1)?.[0];
    expect(persisted).toMatchObject({
      id: invalidated.id,
      sessionId: null,
      modelRecoverySource: {
        sessionId: 'thread-before-invalidation',
        providerState: { threadId: 'thread-before-invalidation' },
      },
    });

    const restartedConversation: Conversation = {
      ...invalidated,
      modelRecoverySource: persisted?.modelRecoverySource,
    };
    const restarted = createRepository(restartedConversation);

    await expect(restarted.repository.recoverMissingSelectedModels())
      .resolves.toMatchObject([{ id: restartedConversation.id }]);
    expect(recoverConversationModelSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'thread-before-invalidation',
        providerState: { threadId: 'thread-before-invalidation' },
      }),
      '/vault',
      expect.any(Object),
    );
    expect(restarted.repository.getMetadataSync(restartedConversation.id)?.modelRecoverySource).toBeUndefined();
    expect(restarted.persistence.saveMetadata).toHaveBeenCalledWith(
      expect.not.objectContaining({ modelRecoverySource: expect.anything() }),
    );
  });

  it('retires an unresolved recovery locator when a fresh provider session is accepted', async () => {
    const recoverySource = createConversation('fresh-session-supersedes-recovery');
    recoverySource.providerId = 'codex';
    recoverySource.sessionId = 'old-thread';
    recoverySource.providerState = { threadId: 'old-thread' };
    const invalidated: Conversation = {
      ...recoverySource,
      sessionId: null,
      providerState: undefined,
    };
    const recoverConversationModelSelection = vi.fn(async (conversation: Conversation) => (
      conversation.sessionId === 'fresh-thread'
        ? 'openai-codex/gpt-5.6'
        : null
    ));
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      hasConversationModelRecoverySource: (conversation: Conversation) => (
        typeof conversation.sessionId === 'string'
      ),
      recoverConversationModelSelection,
    });
    const firstRun = createRepository(invalidated);

    firstRun.repository.registerHistoricalModelRecoverySources([recoverySource]);
    await expect(firstRun.repository.recoverMissingSelectedModels()).resolves.toEqual([]);
    firstRun.repository.registerExecutionBinding(invalidated.id, 'binding-1', 1);
    await expect(firstRun.repository.persistExecutionSnapshot(
      invalidated.id,
      'binding-1',
      1,
      {
        providerId: 'codex',
        revision: 1,
        status: 'idle',
        providerSessionId: 'fresh-thread',
        providerState: { threadId: 'fresh-thread' },
      },
    )).resolves.toBe(true);

    const persisted = firstRun.persistence.saveMetadata.mock.calls.at(-1)?.[0];
    expect(firstRun.repository.getMetadataSync(invalidated.id)!.modelRecoverySource).toBeUndefined();
    expect(persisted).toMatchObject({
      sessionId: 'fresh-thread',
      providerState: { threadId: 'fresh-thread' },
    });
    expect(persisted).not.toHaveProperty('modelRecoverySource');

    const restartedConversation: Conversation = {
      ...invalidated,
      sessionId: persisted?.sessionId ?? null,
      providerState: persisted?.providerState,
    };
    const restarted = createRepository(restartedConversation);

    await expect(restarted.repository.recoverMissingSelectedModels())
      .resolves.toMatchObject([{ id: restartedConversation.id }]);
    expect(recoverConversationModelSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'fresh-thread',
        providerState: { threadId: 'fresh-thread' },
      }),
      '/vault',
      expect.any(Object),
    );
  });

  it('coalesces lazy and background recovery without replacing the recovered model', async () => {
    const conversation = createConversation('recovery-race');
    conversation.usage = {
      contextTokens: 1,
      contextWindow: 200_000,
      inputTokens: 1,
      model: 'opus',
      percentage: 1,
    };
    let finishRecovery: (model: string | null) => void = () => undefined;
    const recoverConversationModelSelection = vi.fn(() => new Promise<string | null>(
      resolve => { finishRecovery = resolve; },
    ));
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      recoverConversationModelSelection,
    });
    const { repository } = createRepository(conversation);

    const backgroundRecovery = repository.recoverMissingSelectedModels();
    const lazyInitialization = repository.loadHistory(conversation.id);
    finishRecovery('claude-code/retired-native-model');

    await expect(Promise.all([backgroundRecovery, lazyInitialization]))
      .resolves.toEqual([[expect.objectContaining({ id: conversation.id, selectedModel: 'claude-code/retired-native-model' })], expect.objectContaining({ id: conversation.id })]);
    expect(recoverConversationModelSelection).toHaveBeenCalledTimes(1);
    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('claude-code/retired-native-model');
  });

  it('leaves usage fallback unpersisted when native model recovery is unresolved', async () => {
    const conversation = createConversation('unresolved-model');
    conversation.usage = {
      contextTokens: 1,
      contextWindow: 200_000,
      inputTokens: 1,
      model: 'opus',
      percentage: 1,
    };
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      recoverConversationModelSelection: vi.fn().mockResolvedValue(null),
    });
    const { repository, persistence } = createRepository(conversation);

    await repository.loadHistory(conversation.id);

    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBeUndefined();
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
  });

  it('retains usage migration when the provider has no native recovery source', async () => {
    const conversation = createConversation('usage-only-model');
    conversation.usage = {
      contextTokens: 1,
      contextWindow: 200_000,
      inputTokens: 1,
      model: 'opus',
      percentage: 1,
    };
    const recoverConversationModelSelection = vi.fn().mockResolvedValue(null);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      hasConversationModelRecoverySource: vi.fn().mockReturnValue(false),
      recoverConversationModelSelection,
    });
    const { repository, persistence } = createRepository(conversation);

    await repository.loadHistory(conversation.id);

    expect(recoverConversationModelSelection).not.toHaveBeenCalled();
    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('opus');
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      selectedModel: 'opus',
    }));
  });

  it('persists the provider default when an unsupported legacy usage model is unavailable', async () => {
    const conversation = createConversation('usage-unavailable-model');
    conversation.usage = {
      contextTokens: 1,
      contextWindow: 200_000,
      inputTokens: 1,
      model: 'claude-code/retired-native-model',
      percentage: 1,
    };
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: vi.fn().mockResolvedValue({}),
      hasConversationModelRecoverySource: vi.fn().mockReturnValue(false),
      recoverConversationModelSelection: vi.fn().mockResolvedValue(null),
    });
    const { repository, persistence } = createRepository(conversation);

    await repository.loadHistory(conversation.id);

    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('opus');
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      selectedModel: 'opus',
    }));
  });

  it('preserves an unavailable stored selection while provider options are empty', async () => {
    const conversation = createConversation('temporarily-empty-catalog');
    conversation.selectedModel = 'claude-code/historical-model';
    vi.spyOn(ProviderRegistry, 'getModelPolicy').mockReturnValue({
      ...modelPolicy,
      getModelOptions: () => [],
      getDefaultModel: () => null,
      normalizeModelVariant: (model: string) => model,
    });
    const { repository, persistence } = createRepository(conversation);

    await repository.loadHistory(conversation.id);

    expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('claude-code/historical-model');
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
  });

  it('preserves unavailable models during provider reconciliation', async () => {
    const affected = createConversation('affected-model');
    affected.selectedModel = 'claude-code/retired-model';
    const unaffected = createConversation('unaffected-model');
    unaffected.providerId = 'codex';
    unaffected.selectedModel = 'openai-codex/retired-model';
    const { repository, persistence } = createRepository(affected);
    repository.replaceAll([affected, unaffected]);

    await expect(repository.reconcileSelectedModels('claude'))
      .resolves.toEqual([]);

    expect(repository.getMetadataSync(affected.id)!.selectedModel).toBe('claude-code/retired-model');
    expect(unaffected.selectedModel).toBe('openai-codex/retired-model');
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
  });

  it('reports whether selected-model metadata is safe for incremental publication', () => {
    const conversation = createConversation('publication-safety');
    const { repository } = createRepository(conversation);

    conversation.selectedModel = 'claude-code/retired-model';
    expect(repository.isSelectedModelPublicationSafe(conversation)).toBe(true);

    conversation.selectedModel = 'opus';
    expect(repository.isSelectedModelPublicationSafe(conversation)).toBe(true);

    conversation.selectedModel = undefined;
    expect(repository.isSelectedModelPublicationSafe(conversation)).toBe(true);

    conversation.providerId = 'unregistered';
    conversation.selectedModel = 'retired-model';
    expect(repository.isSelectedModelPublicationSafe(conversation)).toBe(true);
  });

  it('adopts unavailable model metadata without replacing it', async () => {
    const { repository, persistence } = createRepository(createConversation('existing'));
    const deferred = createConversation('deferred-retired-model');
    deferred.selectedModel = 'claude-code/retired-model';

    await repository.adoptMetadataConversations([{
      conversation: deferred,
      needsMigration: false,
      source: 'device',
    }]);

    expect(repository.getMetadataSync(deferred.id)).toEqual(metadataOf(deferred));
    expect(repository.getMetadataSync(deferred.id)!.selectedModel).toBe('claude-code/retired-model');
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
  });

  it('isolates a queued save from Linked content input mutations', async () => {
    const conversation: Conversation = {
      ...createConversation(),
      linkedContentPath: 'Projects/Authoritative',
    };
    const { repository, persistence } = createRepository(conversation);
    let releaseFirstSave!: () => void;
    let signalFirstSaveStarted!: () => void;
    const firstSaveStarted = new Promise<void>((resolve) => {
      signalFirstSaveStarted = resolve;
    });
    persistence.saveMetadata.mockImplementationOnce(() => new Promise<void>((resolve) => {
      signalFirstSaveStarted();
      releaseFirstSave = resolve;
    }));

    const firstSave = repository.rename(conversation.id, 'First');
    await firstSaveStarted;
    const secondSave = repository.setPlacement(conversation.id, { isPinned: true });
    (conversation as { linkedContentPath?: string }).linkedContentPath = 'Projects/Leaked';
    releaseFirstSave();

    await Promise.all([firstSave, secondSave]);

    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({
        linkedContentPath: 'Projects/Authoritative',
        isPinned: true,
      }),
    );
    expect(repository.getMetadataSync(conversation.id)!.linkedContentPath).toBe('Projects/Authoritative');
  });

  it('deduplicates concurrent history loads and reads history again for a later load', async () => {
    let release!: () => void;
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => { started = resolve; });
    const hydrateConversationHistory = vi.fn(async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {};
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const conversation = createConversation();
    const { repository } = createRepository(conversation);

    const first = repository.loadHistory(conversation.id);
    const second = repository.loadHistory(conversation.id);
    await readStarted;
    expect(hydrateConversationHistory).toHaveBeenCalledTimes(1);

    release();
    await expect(Promise.all([first, second])).resolves.toEqual([conversation, conversation]);
    // The repository keeps no transcript, so a later reader reads native history again.
    hydrateConversationHistory.mockResolvedValueOnce({});
    await repository.loadHistory(conversation.id);

    expect(hydrateConversationHistory).toHaveBeenCalledTimes(2);
  });

  it('durably saves a relocated session reference before hydrating history', async () => {
    const conversation = createConversation();
    conversation.lastActivityAt = 42;
    const prepareRelocatedConversationSession = vi.fn(async () => ({
      sessionId: null,
      providerState: { previousProviderSessionIds: ['session-1'] },
    }));
    const getConversationSessionAvailability = vi.fn().mockResolvedValue('relocated');
    const hydrateConversationHistory = vi.fn().mockResolvedValue({
      messages: [{ id: 'message-1', role: 'user', content: 'Recovered', timestamp: 1 }],
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      prepareRelocatedConversationSession,
      hydrateConversationHistory,
    });
    const { repository, persistence } = createRepository(conversation);

    const loaded = await repository.loadHistory(conversation.id);

    expect(loaded).toMatchObject({ id: conversation.id });
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      sessionId: null,
      providerState: { previousProviderSessionIds: ['session-1'] },
      lastActivityAt: 42,
    }));
    expect(loaded!.messages.map(message => message.content)).toEqual(['Recovered']);

  });

  it('allows hydration to retry after a provider history failure', async () => {
    const hydrateConversationHistory = vi.fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const conversation = createConversation();
    const { repository } = createRepository(conversation);

    await expect(repository.loadHistory(conversation.id)).rejects.toThrow('temporary failure');
    await expect(repository.loadHistory(conversation.id)).resolves.toMatchObject({ id: conversation.id });

    expect(hydrateConversationHistory).toHaveBeenCalledTimes(2);
  });

  it('does not return a conversation deleted while hydration is in flight', async () => {
    let releaseHydration!: () => void;
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => { started = resolve; });
    const hydrateConversationHistory = vi.fn(async () => {
      started();
      await new Promise<void>((resolve) => {
        releaseHydration = resolve;
      });
      return {};
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);

    const hydration = repository.loadHistory(conversation.id);
    await readStarted;
    const deletion = repository.delete(conversation.id);

    releaseHydration();

    await expect(hydration).resolves.toBeNull();
    await expect(deletion).resolves.toBeUndefined();
    expect(repository.getMetadataSync(conversation.id)).toBeNull();
    expect(persistence.deleteCurrentMetadata).toHaveBeenCalledWith(conversation.id);
  });

  it('joins a repeated delete instead of cleaning up before the record is durably removed', async () => {
    const conversation = createConversation();
    const { repository, persistence, onConversationDeleted } = createRepository(conversation);
    let releaseRemoval!: () => void;
    persistence.deleteCurrentMetadata.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    }));

    const first = repository.delete(conversation.id);
    const repeated = repository.delete(conversation.id);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onConversationDeleted).not.toHaveBeenCalled();

    releaseRemoval();
    await expect(Promise.all([first, repeated])).resolves.toEqual([undefined, undefined]);
    expect(onConversationDeleted).toHaveBeenCalledTimes(1);
    expect(persistence.deleteCurrentMetadata).toHaveBeenCalledTimes(1);
    expect(repository.getMetadataSync(conversation.id)).toBeNull();
  });

  it('lets a deleted conversation\'s session release its history', async () => {
    const conversation = createConversation();
    const { repository } = createRepository(conversation);
    await repository.delete(conversation.id);

    await expect(repository.releaseHistory(conversation.id, () => true)).resolves.toBe(true);
  });

  it('does not return an already hydrated conversation deleted while model reconciliation is in flight', async () => {
    let markReconciliationStarted!: () => void;
    let releaseReconciliation!: () => void;
    const reconciliationStarted = new Promise<void>((resolve) => {
      markReconciliationStarted = resolve;
    });
    const reconciliationRelease = new Promise<void>((resolve) => {
      releaseReconciliation = resolve;
    });
    const conversation = createConversation();
    conversation.messages = [{ id: 'message-1', role: 'user', content: 'kept', timestamp: 1 }];
    const { repository, persistence } = createRepository(conversation);
    vi.spyOn(repository['modelRecovery'], 'ensureSelectedModel').mockImplementation(async () => {
      markReconciliationStarted();
      await reconciliationRelease;
    });

    const hydration = repository.loadHistory(conversation.id);
    await reconciliationStarted;
    const deletion = repository.delete(conversation.id);
    releaseReconciliation();

    await expect(hydration).resolves.toBeNull();
    await expect(deletion).resolves.toBeUndefined();
    expect(repository.getMetadataSync(conversation.id)).toBeNull();
    expect(persistence.deleteCurrentMetadata).toHaveBeenCalledWith(conversation.id);
  });

  it('restarts hydration when provider session identity changes in flight', async () => {
    let markFirstHydrationStarted!: () => void;
    let releaseFirstHydration!: () => void;
    const firstHydrationStarted = new Promise<void>((resolve) => {
      markFirstHydrationStarted = resolve;
    });
    const firstHydrationRelease = new Promise<void>((resolve) => {
      releaseFirstHydration = resolve;
    });
    const hydrateConversationHistory = vi.fn()
      .mockImplementationOnce(async () => {
        markFirstHydrationStarted();
        await firstHydrationRelease;
        return { messages: [{ id: 'old-message', role: 'assistant', content: 'Old session', timestamp: 1 }] };
      })
      .mockResolvedValueOnce(undefined);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const conversation = createConversation();
    const { repository } = createRepository(conversation);

    const staleHydration = repository.loadHistory(conversation.id);
    await firstHydrationStarted;
    await repository.update(conversation.id, { sessionId: 'session-2' });
    releaseFirstHydration();

    await expect(staleHydration).resolves.toBeNull();
    await expect(repository.loadHistory(conversation.id)).resolves.toMatchObject({ id: conversation.id });
    expect(hydrateConversationHistory).toHaveBeenCalledTimes(2);
  });

  it('merges mixed metadata authority once in stable order and admits duplicate IDs once', async () => {
    const { repository, persistence } = createRepository();
    repository.replaceAll([]);
    const first = createConversation('first');
    const second = createConversation('second');
    const third = createConversation('third');
    const targets = new Map<string, 'device' | 'unscoped'>([
      ['first', 'unscoped'], ['second', 'device'], ['third', 'unscoped'],
    ]);
    const added = repository.mergeMetadataConversations([first, second, third, { ...first }], targets);
    expect(added).toEqual([first, second, third]);
    expect(repository.list().map(({ id }) => id)).toEqual(['first', 'second', 'third']);
    await repository.persistConversations(added);
    expect(persistence.saveMetadata.mock.calls.map(([, target]) => target)).toEqual(['unscoped', undefined, 'unscoped']);
  });

  it('merges background metadata without replacing a seeded conversation', async () => {
    const existing = createConversation('existing');
    existing.messages = [{ id: 'message-1', role: 'user', content: 'kept', timestamp: 1 }];
    const { repository } = createRepository(existing);
    const duplicate = createConversation('existing');
    const added = createConversation('added');
    added.lastActivityAt = 2;

    const merged = repository.mergeMetadataConversations([duplicate, added]);

    expect(merged).toEqual([added]);
    expect(repository.getMetadataSync('existing')).toEqual(metadataOf(existing));
    await expect(repository.loadHistory('existing')).resolves.toMatchObject({ messages: existing.messages });
    expect(repository.list().map(conversation => conversation.id)).toEqual(['added', 'existing']);
  });

  it('does not resurrect a deleted conversation from a late background metadata batch', async () => {
    const conversation = createConversation('deleted');
    const { repository } = createRepository(conversation);
    await repository.delete(conversation.id);

    const merged = repository.mergeMetadataConversations([
      createConversation(conversation.id),
    ]);

    expect(merged).toEqual([]);
    expect(repository.getMetadataSync(conversation.id)).toBeNull();
  });

  it('discards an exact unresolved metadata shell and invalidates its in-flight hydration', async () => {
    let markHydrationStarted!: () => void;
    let releaseHydration!: () => void;
    const hydrationStarted = new Promise<void>((resolve) => {
      markHydrationStarted = resolve;
    });
    const hydrationRelease = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: async () => {
        markHydrationStarted();
        await hydrationRelease;
        return {};
      },
    });
    const shell = createConversation('unresolved');
    const { repository, persistence } = createRepository(shell);
    repository.registerExecutionBinding(shell.id, 'binding-1', 1);

    const hydration = repository.loadHistory(shell.id);
    await hydrationStarted;
    repository.discardUnresolvedMetadataShells([repository.getMetadataSync(shell.id)!]);
    releaseHydration();

    await expect(hydration).resolves.toBeNull();
    await expect(repository.persistExecutionSnapshot(
      shell.id,
      'binding-1',
      1,
      {
        providerId: 'claude',
        revision: 1,
        status: 'idle',
        providerSessionId: 'provider-session-1',
      },
    )).resolves.toBe(false);
    expect(repository.getMetadataSync(shell.id)).toBeNull();
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
    expect(persistence.deleteCurrentMetadata).not.toHaveBeenCalled();
  });

  it('allows a discarded unresolved shell ID to be published again', () => {
    const shell = createConversation('temporarily-unresolved');
    const { repository } = createRepository(shell);

    repository.discardUnresolvedMetadataShells([repository.getMetadataSync(shell.id)!]);
    const replacement = createConversation(shell.id);
    const merged = repository.mergeMetadataConversations([replacement]);

    expect(merged).toEqual([replacement]);
    expect(repository.getMetadataSync(shell.id)).toEqual(metadataOf(replacement));
  });

  it('does not discard or invalidate a replacement object with the same conversation ID', async () => {
    const unresolvedShell = createConversation('replaced');
    const { repository, persistence } = createRepository(unresolvedShell);
    const staleSnapshot = repository.getMetadataSync(unresolvedShell.id)!;
    const replacement = createConversation(unresolvedShell.id);
    repository.replaceAll([replacement]);
    repository.registerExecutionBinding(replacement.id, 'replacement-binding', 2);

    repository.discardUnresolvedMetadataShells([staleSnapshot]);

    expect(repository.getMetadataSync(replacement.id)).toEqual(metadataOf(replacement));
    await expect(repository.persistExecutionSnapshot(
      replacement.id,
      'replacement-binding',
      2,
      {
        providerId: 'claude',
        revision: 1,
        status: 'idle',
        providerSessionId: 'replacement-provider-session',
      },
    )).resolves.toBe(true);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: replacement.id,
      sessionId: 'replacement-provider-session',
    }));
  });
});

it('does not require a metadata write to keep an unavailable selection', async () => {
  const conversation = createConversation('unavailable');
  conversation.selectedModel = 'claude-code/retired-model';
  conversation.providerState = {
    providerSessionId: 'provider-session-1',
    subagentData: {
      'agent-1': {
        id: 'agent-1',
        description: 'Preserved agent',
        isExpanded: false,
        status: 'completed',
        toolCalls: [],
      },
    },
  };
  const { repository, persistence } = createRepository(conversation);
  persistence.saveMetadata.mockRejectedValue(new Error('disk full'));
  await expect(repository.reconcileSelectedModels('claude')).resolves.toEqual([]);
  expect(repository.getMetadataSync(conversation.id)!.selectedModel).toBe('claude-code/retired-model');
  expect(persistence.saveMetadata).not.toHaveBeenCalled();
  expect(repository.getMetadataSync(conversation.id)!.providerState).toEqual({
    providerSessionId: 'provider-session-1',
    subagentData: {
      'agent-1': {
        id: 'agent-1',
        description: 'Preserved agent',
        isExpanded: false,
        status: 'completed',
        toolCalls: [],
      },
    },
  });
});

it('adopts already-published shells without repeated linear record lookup', async () => {
  const { repository } = createRepository();
  const records = Array.from({ length: 512 }, (_, index) => ({ ...createConversation(`indexed-${index}`), providerId: 'audit-unregistered' }));
  repository.replaceAll(records);
  const find = vi.spyOn(repository['conversations'], 'find');
  await repository.adoptMetadataConversations(records.map(conversation => ({ conversation, needsMigration: false, source: 'device' })));
  expect(find).not.toHaveBeenCalled();
  expect(repository.getMetadataSync('indexed-511')?.id).toBe('indexed-511');
  expect(repository.list()).toHaveLength(512);
});

describe('ConversationRepository transcript ownership', () => {
  afterEach(() => vi.restoreAllMocks());

  const subagentData: Record<string, SubagentInfo> = { 'task-1': {
    id: 'task-1', description: 'Helper', status: 'completed', result: 'Recovered result', isExpanded: false, toolCalls: [],
  } };

  it('keeps stored subagent recovery data when a history read finds no native transcript', async () => {
    const { repository, persistence } = createRepository({ ...createConversation(), providerState: { subagentData } });

    await repository.loadHistory('conversation-1');
    await repository.rename('conversation-1', 'Renamed');

    expect(persistence.saveMetadata.mock.calls.at(-1)![0]).toMatchObject({
      title: 'Renamed', providerState: { subagentData: { 'task-1': { result: 'Recovered result' } } },
    });
  });

  it('keeps no transcript a binding check returns', async () => {
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability: async () => 'relocated',
      hydrateConversationHistory: async () => ({}),
      prepareRelocatedConversationSession: async () => ({
        sessionId: 'moved-session',
        messages: [{ id: 'native', role: 'user', content: 'Read while relocating', timestamp: 1 }],
      }),
    });
    const { repository } = createRepository();

    await expect(repository.ensureReconciled('conversation-1')).resolves.toMatchObject({ sessionId: 'moved-session' });

    await expect(repository.loadHistory('conversation-1')).resolves.toMatchObject({ messages: [] });
  });

  it('checks the binding again for a session after another reader read history', async () => {
    const getConversationSessionAvailability = vi.fn(async () => 'available' as const);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();

    await repository.loadHistory('conversation-1');
    await repository.loadHistory('conversation-1', { forSession: true });
    await repository.ensureReconciled('conversation-1');

    expect(getConversationSessionAvailability).toHaveBeenCalledTimes(2);
  });

  it('checks a kept binding again only after the binding changes', async () => {
    const getConversationSessionAvailability = vi.fn(async () => 'available' as const);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();

    await repository.loadHistory('conversation-1', { forSession: true });
    // Neither another reader nor a metadata write undoes the session's kept check.
    await repository.loadHistory('conversation-1');
    await repository.rename('conversation-1', 'Renamed');
    await repository.ensureReconciled('conversation-1');
    expect(getConversationSessionAvailability).toHaveBeenCalledTimes(1);
    await repository.update('conversation-1', { sessionId: 'session-2' });
    await repository.ensureReconciled('conversation-1');

    expect(getConversationSessionAvailability).toHaveBeenCalledTimes(2);
  });

  it('shrinks stored provider state on release after a save changed the binding', async () => {
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      deriveTranscriptProviderState: input => ({ ...input.providerState, derived: input.messages.length }),
      buildPersistedProviderState: input => ({ stored: (input.providerState as { derived?: number } | undefined)?.derived }),
    });
    const { repository } = createRepository();
    const messages = [{ id: 'user', role: 'user' as const, content: 'Rewound', timestamp: 1 }];

    await repository.update('conversation-1', { messages, resumeAtMessageId: 'checkpoint' });
    expect(repository.getMetadataSync('conversation-1')?.providerState).toEqual({ derived: 1 });
    await expect(repository.releaseHistory('conversation-1', () => true)).resolves.toBe(true);

    expect(repository.getMetadataSync('conversation-1')?.providerState).toEqual({ stored: 1 });
  });

  it('serves a retained seed to every reader, across a release, until the session saves its own transcript', async () => {
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();
    const seed = [{ id: 'seed', role: 'user' as const, content: 'Forked prompt', timestamp: 1 }];
    await repository.update('conversation-1', { messages: seed }, { retainHistory: true });

    await expect(repository.loadHistory('conversation-1', { forSession: true })).resolves.toMatchObject({ messages: seed });
    await expect(repository.loadHistory('conversation-1')).resolves.toMatchObject({ messages: seed });
    // An unsent fork's history has no native copy to rebuild from yet.
    await expect(repository.releaseHistory('conversation-1', () => true)).resolves.toBe(true);
    await expect(repository.loadHistory('conversation-1', { forSession: true })).resolves.toMatchObject({ messages: seed });
    await repository.update('conversation-1', { messages: [...seed, { id: 'reply', role: 'assistant', content: 'Reply', timestamp: 2 }] });

    await expect(repository.loadHistory('conversation-1')).resolves.toMatchObject({ messages: [] });
  });

  it('publishes the provider state its write persisted while the session keeps changing the transcript', async () => {
    const { repository, persistence } = createRepository();
    let written!: () => void;
    const writeStarted = new Promise<void>(resolve => { written = resolve; });
    let finishWrite!: () => void;
    persistence.saveMetadata.mockImplementationOnce(async () => {
      written();
      await new Promise<void>(resolve => { finishWrite = resolve; });
    });
    const subagent = { ...subagentData['task-1'], result: 'Saved result' };
    const messages: Conversation['messages'] = [{
      id: 'assistant', role: 'assistant', content: '', timestamp: 1,
      toolCalls: [{ id: 'task-1', name: 'Agent', input: {}, status: 'completed', subagent }],
    }];

    const saving = repository.update('conversation-1', { messages });
    await writeStarted;
    subagent.result = 'Unsaved result';
    finishWrite();
    await saving;
    await repository.rename('conversation-1', 'Renamed');

    expect(persistence.saveMetadata.mock.calls.at(-1)![0]).toMatchObject({
      providerState: { subagentData: { 'task-1': { result: 'Saved result' } } },
    });
  });

  it('starts a new binding check for a caller that arrives after the binding changed', async () => {
    let started!: () => void;
    const firstCheck = new Promise<void>(resolve => { started = resolve; });
    let finishFirst!: () => void;
    const getConversationSessionAvailability = vi.fn(async () => {
      if (getConversationSessionAvailability.mock.calls.length === 1) {
        started();
        await new Promise<void>(resolve => { finishFirst = resolve; });
      }
      return 'available' as const;
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();

    const stale = repository.loadHistory('conversation-1');
    await firstCheck;
    await repository.update('conversation-1', { sessionId: 'session-2' });
    const current = repository.loadHistory('conversation-1');
    finishFirst();

    await expect(stale).resolves.toBeNull();
    await expect(current).resolves.toMatchObject({ sessionId: 'session-2' });
  });

  it('keeps the session binding check regardless of when a joined reader finishes', async () => {
    let started!: () => void;
    const checking = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const getConversationSessionAvailability = vi.fn(async () => {
      if (getConversationSessionAvailability.mock.calls.length === 1) {
        started();
        await new Promise<void>(resolve => { finish = resolve; });
      }
      return 'available' as const;
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();

    const session = repository.loadHistory('conversation-1', { forSession: true });
    await checking;
    const reader = repository.loadHistory('conversation-1');
    finish();
    await session;
    await reader;
    await repository.ensureReconciled('conversation-1');

    expect(getConversationSessionAvailability).toHaveBeenCalledOnce();
  });

  it('does not keep a binding check made for a reader whose history read failed', async () => {
    const getConversationSessionAvailability = vi.fn(async () => 'available' as const);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      getConversationSessionAvailability,
      hydrateConversationHistory: async () => { throw new Error('unreadable'); },
    });
    const { repository } = createRepository();

    await expect(repository.loadHistory('conversation-1')).rejects.toThrow('unreadable');
    await repository.ensureReconciled('conversation-1');

    expect(getConversationSessionAvailability).toHaveBeenCalledTimes(2);
  });

  it('retries model recovery for a session after a reader found the model unrecoverable', async () => {
    let model: string | null = null;
    const recoverConversationModelSelection = vi.fn(async () => model);
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hasConversationModelRecoverySource: () => true,
      recoverConversationModelSelection,
      hydrateConversationHistory: async () => ({}),
    });
    const { repository } = createRepository();

    await repository.loadHistory('conversation-1');
    model = 'sonnet';
    await repository.loadHistory('conversation-1', { forSession: true });

    expect(recoverConversationModelSelection).toHaveBeenCalledTimes(2);
    expect(repository.getMetadataSync('conversation-1')?.selectedModel).toBe('sonnet');
  });

  it('starts a new history read for a caller that arrives after the binding changed', async () => {
    let started!: () => void;
    const firstRead = new Promise<void>(resolve => { started = resolve; });
    let finishFirst!: () => void;
    const hydrateConversationHistory = vi.fn(async () => {
      if (hydrateConversationHistory.mock.calls.length === 1) {
        started();
        await new Promise<void>(resolve => { finishFirst = resolve; });
      }
      return {};
    });
    vi.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      ...historyService,
      hydrateConversationHistory,
    });
    const { repository } = createRepository();

    const stale = repository.loadHistory('conversation-1');
    await firstRead;
    await repository.update('conversation-1', { sessionId: 'session-2' });
    const current = repository.loadHistory('conversation-1');
    finishFirst();

    await expect(stale).resolves.toBeNull();
    await expect(current).resolves.toMatchObject({ sessionId: 'session-2' });
  });
});
