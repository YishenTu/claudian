import '@/providers';

import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import type { ConversationPersistence } from '@/app/storage/ConversationPersistenceStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { TitleGenerationResult, TitleGenerationService } from '@/core/providers/types';
import type { ClaudianSettings, Conversation } from '@/core/types';
import { ConversationTitleGeneration } from '@/features/chat/conversation/ConversationTitleGeneration';

function createFixture(result: TitleGenerationResult = { success: true, title: 'Generated title' }) {
  const settings = {
    enableAutoTitleGeneration: true,
    titleGenerationModel: 'haiku',
    providerConfigs: { claude: claudeCatalogFixture(['haiku']) },
  } as unknown as ClaudianSettings;
  const at = testDate().getTime();
  const conversation: Conversation = {
    id: 'conversation-1', providerId: 'claude', title: 'Original title', selectedModel: 'haiku',
    createdAt: at, lastActivityAt: at, sessionId: 'native',
    messages: [{ id: 'user', role: 'user', content: 'Explain the note', timestamp: at }],
  };
  const persistence = {
    metadataReader: {},
    saveMetadata: vi.fn().mockResolvedValue(undefined),
    deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
  } as unknown as ConversationPersistence;
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => '/vault',
    persistence,
    onConversationDeleted: async () => undefined,
  });
  repository.replaceAll([conversation]);
  const started = deferred<void>();
  const finishGeneration = deferred<void>();
  const completed = deferred<void>();
  const service: TitleGenerationService = {
    async generateTitle(id, _content, callback) {
      started.resolve();
      await finishGeneration.promise;
      try { await callback(id, result); }
      finally { completed.resolve(); }
    },
    cancel() {},
  };
  const titles = new ConversationTitleGeneration({
    host: {
      settings,
      getConversationById: id => repository.loadHistory(id),
      renameConversation: repository.rename.bind(repository),
      completeConversationTitleGeneration: (id, expectedTitle, title) => repository.completeTitleGeneration(id, expectedTitle, title),
      updateConversation: async (id, patch) => { await repository.update(id, patch); },
    },
    getService: () => service,
  });
  return { completed, conversation, finishGeneration, persistence, repository, started, titles };
}

it.each(['before', 'during'])('keeps a title chosen by the orchestrator %s first-turn generation', async timing => {
  const { completed, conversation, finishGeneration, repository, started, titles } = createFixture();
  const { id } = await repository.create({ collaborationRole: 'orchestrator' });
  const rename = () => repository.updateCollaboration(id, { title: 'Garden planning' });
  if (timing === 'before') await rename();
  await titles.titleFirstTurn(id, conversation.messages[0]);
  await started.promise;
  expect(repository.getSummary(id)?.title).toBe(timing === 'before' ? 'Garden planning' : 'Explain the note');
  if (timing === 'during') await rename();
  finishGeneration.resolve();
  await completed.promise;
  expect(repository.getMetadataSync(id)).toMatchObject({ title: 'Garden planning', titleGenerationStatus: 'agent' });
});

it.each(['pending', 'committed'])('preserves a manual rename whose metadata write is %s when generation finishes', async timing => {
  const { conversation, finishGeneration, persistence, repository, started, titles } = createFixture();
  const regeneration = titles.regenerate(conversation.id);
  await started.promise;

  const writing = deferred<void>();
  const finishManualSave = deferred<void>();
  vi.mocked(persistence.saveMetadata).mockImplementationOnce(async () => {
    writing.resolve();
    await finishManualSave.promise;
  });
  const manual = repository.rename(conversation.id, 'My chosen title');
  await writing.promise;
  if (timing === 'committed') {
    finishManualSave.resolve();
    await manual;
  }
  finishGeneration.resolve();
  // Drain the completion callback's microtasks while the manual save remains held.
  await new Promise<void>(resolve => setImmediate(resolve));
  finishManualSave.resolve();
  await Promise.all([manual, regeneration]);

  expect(repository.getMetadataSync(conversation.id)).toMatchObject({ title: 'My chosen title' });
  expect(repository.getMetadataSync(conversation.id)?.titleGenerationStatus).toBeUndefined();
  expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
    title: 'My chosen title', titleGenerationStatus: undefined,
  }));
});

it.each([true, false])('commits the generated title and its status together (success: %s)', async success => {
  const result: TitleGenerationResult = success
    ? { success: true, title: 'Generated title' }
    : { success: false, error: 'Unavailable' };
  const { conversation, finishGeneration, persistence, repository, started, titles } = createFixture(result);
  const regeneration = titles.regenerate(conversation.id);
  await started.promise;
  const saved: Array<{ title: string; titleGenerationStatus: Conversation['titleGenerationStatus'] }> = [];
  vi.mocked(persistence.saveMetadata).mockImplementation(async metadata => {
    saved.push({ title: metadata.title, titleGenerationStatus: metadata.titleGenerationStatus });
  });
  finishGeneration.resolve();
  await regeneration;

  const expected = {
    title: success ? 'Generated title' : 'Original title',
    titleGenerationStatus: success ? 'success' : 'failed',
  };
  expect(repository.getMetadataSync(conversation.id)).toMatchObject(expected);
  expect(saved).toEqual([expected]);
});

it.each(['first turn', 'regenerate'])('restores a retry after a title result write fails during %s', async origin => {
  const { completed, conversation, finishGeneration, persistence, repository, started, titles } = createFixture();
  const pending = origin === 'first turn'
    ? titles.titleFirstTurn(conversation.id, conversation.messages[0])
    : titles.regenerate(conversation.id);
  await started.promise;
  expect(repository.getMetadataSync(conversation.id)?.titleGenerationStatus).toBe('pending');
  vi.mocked(persistence.saveMetadata).mockRejectedValueOnce(new Error('Write failed'));
  finishGeneration.resolve();
  await Promise.all([pending, completed.promise]);
  const expected = {
    title: origin === 'first turn' ? 'Explain the note' : 'Original title', titleGenerationStatus: 'failed',
  };
  expect(repository.getMetadataSync(conversation.id)).toMatchObject(expected);
  expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining(expected));
  await titles.regenerate(conversation.id);
  expect(repository.getMetadataSync(conversation.id)?.title).toBe('Generated title');
});

it('reports a persistent write failure to the retry action', async () => {
  const { conversation, finishGeneration, persistence, started, titles } = createFixture();
  const pending = titles.regenerate(conversation.id);
  await started.promise;
  vi.mocked(persistence.saveMetadata).mockRejectedValue(new Error('Still unavailable'));
  finishGeneration.resolve();
  await expect(pending).rejects.toThrow('Still unavailable');
});

it('does not recreate a conversation deleted before title completion', async () => {
  const { conversation, finishGeneration, persistence, repository, started, titles } = createFixture();
  const regeneration = titles.regenerate(conversation.id);
  await started.promise;
  await repository.delete(conversation.id);
  vi.mocked(persistence.saveMetadata).mockClear();
  finishGeneration.resolve();
  await regeneration;

  expect(repository.getMetadataSync(conversation.id)).toBeNull();
  expect(persistence.saveMetadata).not.toHaveBeenCalled();
});

it.each(['.NET dependency injection', '...explain this error', '? Why does this happen', '.NET dependency injection  \nMore details'])('commits the first-turn generated title after a punctuation-leading prompt: %s', async prompt => {
  const { completed, conversation, finishGeneration, persistence, repository, started, titles } = createFixture();
  conversation.messages[0].content = prompt;

  await titles.titleFirstTurn(conversation.id, conversation.messages[0]);
  await started.promise;
  finishGeneration.resolve();
  await completed.promise;

  expect(repository.getMetadataSync(conversation.id)).toMatchObject({ title: 'Generated title', titleGenerationStatus: 'success' });
  expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Generated title', titleGenerationStatus: 'success' }));
});
