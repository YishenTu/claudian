/** @vitest-environment jsdom */
import { deferred } from '@test/helpers/async';
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { holdResponse } from '@test/helpers/ConversationPorts';
import { useNextTaskAnimationFrames } from '@test/helpers/dom/animationFrames';
import { registerChatTestProvider } from '@test/helpers/features/chat/ChatProviderFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createManager, createPlugin, forkRequestFrom, holdHistory } from '@test/helpers/features/chat/TabManagerIntegrationHarness';
import { testClock } from '@test/helpers/testClock';
import { fireEvent, screen, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ForkContext } from '@/features/chat/conversation/forkSourceTypes';
import { handleForkRequest } from '@/features/chat/sessions/SessionForkSource';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';

const VIEWER_FORKS = { showsPreviews: () => true };
let provider: ReturnType<typeof registerChatTestProvider>;
beforeEach(() => {
  vi.clearAllMocks();
  useNextTaskAnimationFrames();
  provider = registerChatTestProvider('claude', { models: [{ value: 'claude-default', label: 'Claude' }] });
});

function forkContext(overrides: Partial<ForkContext> = {}): ForkContext {
  return { messages: [], providerId: 'claude', resumeAt: 'assistant-checkpoint', sourceConversationId: null, sourceSessionId: 'native-session', ...overrides };
}

function choose(target: 'new-tab' | 'current-tab' = 'new-tab') {
  const dialog = screen.getByRole('dialog', { name: t('chat.fork.chooseTarget') });
  fireEvent.click(within(dialog).getByRole('button', { name: t(target === 'new-tab' ? 'chat.fork.targetNewTab' : 'chat.fork.targetCurrentTab') }));
}

function holdProviderState() {
  const started = deferred<void>();
  const reply = deferred<Record<string, unknown>>();
  vi.spyOn(provider.history, 'buildForkProviderState').mockImplementationOnce(() => { started.resolve(); return reply.promise; });
  return { started: started.promise, release: () => reply.resolve({ fork: true }) };
}

it('preserves linked content, source project, messages, and provider state in a new fork', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab('source-conversation'))!;
  const messages: ForkContext['messages'] = [{ id: 'latest', role: 'assistant', content: 'Done', timestamp: Date.now() }];
  const fork = forkRequestFrom(manager, source)(forkContext({ linkedContentPath: 'Projects', profileId: 'writer', projectId: 'project-1', messages, sourceConversationId: source.conversationId }));
  choose();
  await fork;
  expect(plugin.createConversation).toHaveBeenCalledWith(expect.objectContaining({
    linkedContentPath: 'Projects', providerId: 'claude', profileId: 'writer', projectId: 'project-1',
    origin: { kind: 'fork', conversationId: source.conversationId },
  }));
  // No session holds the fork yet, so its history is retained until the child's first save.
  expect(plugin.updateConversation).toHaveBeenCalledWith('forked', expect.objectContaining({ messages, providerState: { fork: true } }), { retainHistory: true });
  expect(manager.getActiveTab()?.conversationId).toBe('forked');
  expect(manager.getTabCount()).toBe(2);
});

it.each(['orchestrator', 'worker'] as const)('starts an independent chat with the source choices when forking a session with role %s', async role => {
  registerChatTestProvider('codex');
  const model = `openai-codex/${TEST_CODEX_MODEL}`;
  const plugin = await createPlugin({
    settings: {
      providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG } },
      savedProviderPermissionMode: { codex: 'yolo' }, savedProviderEffort: { codex: 'high' },
    },
    getConversationMetadata: id => repository.getMetadataSync(id),
    getConversationById: async id => {
      const metadata = repository.getMetadataSync(id);
      return metadata && { ...metadata, messages: [] };
    },
    createConversation: options => repository.create(options),
    updateConversation: async (id, patch, options) => { await repository.update(id, patch, options); },
  });
  const repository = new ConversationRepository({
    projects: createProjectsFake([projectRecord({ id: 'launch' })]),
    providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
    getSettings: () => plugin.settings, getVaultPath: () => plugin.providerHost.workingDirectory,
    persistence: new ConversationPersistenceStore(plugin.storage.getAdapter(), plugin.storage.installationKey),
    onConversationDeleted: async () => undefined,
  });
  const choices = { providerId: 'codex', selectedModel: model, profileId: 'reviewer' };
  const root = await repository.create({ ...choices, chatRole: 'orchestrator', projectId: 'launch' });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Release' });
  const parent = role === 'worker'
    ? await repository.create({ ...choices, chatRole: role, origin: { kind: 'session-tool', conversationId: root.id } })
    : root;
  expect(parent.chatMembership?.role).toBe(role);
  await repository.update(parent.id, {
    sessionId: 'native-parent', selectedReasoning: 'low', selectedPermissionMode: 'normal', selectedServiceTier: 'priority',
  });
  const { manager } = await createManager(plugin, {}, {}, VIEWER_FORKS);
  const source = (await manager.createTab(parent.id))!;
  source.state.messages = [{
    id: 'reply', role: 'assistant', content: 'Done', assistantMessageId: 'checkpoint', timestamp: testClock()().getTime(),
  }];
  const runtime = source.session.runtime;
  await handleForkRequest({
    conversationId: parent.id, providerId: parent.providerId, draftModel: null,
    state: source.state, executionCoordinator: runtime.executionCoordinator,
    settledTranscriptEnd: messages => runtime.model.settledTranscriptEnd(messages),
  }, plugin, 'reply', forkRequestFrom(manager, source), () => !runtime.isDisposed);
  const child = manager.getActiveTab()!;
  expect(child.conversationId).not.toBe(parent.id);
  const fork = repository.getMetadataSync(child.conversationId!);
  expect(fork).toMatchObject({
    projectId: 'launch', origin: { kind: 'fork', conversationId: parent.id },
    chatMembership: { role: 'orchestrator', orchestratorId: child.conversationId, taskFolderPath: 'Release' },
    profileId: 'reviewer', selectedModel: model, selectedReasoning: 'low', selectedPermissionMode: 'normal', selectedServiceTier: 'priority',
  });
  await repository.updateChatContext(root.id, { taskFolderPath: 'Next release' });
  expect(repository.getSummary(child.conversationId!)?.chatMembership?.taskFolderPath).toBe('Release');
  await repository.updateChatContext(child.conversationId!, { taskFolderPath: 'Alternative' });
  expect(repository.getSummary(parent.id)?.chatMembership?.taskFolderPath).toBe('Next release');
});

it.each(['rebind', 'shutdown'] as const)('aborts when the source is invalidated during provider-state creation (%s)', async invalidation => {
  const state = holdProviderState();
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab('conversation-a'))!;
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  choose();
  await state.started;
  if (invalidation === 'rebind') await manager.openConversation('conversation-b');
  else source.session.runtime.beginShutdown();
  state.release();
  await fork;
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: invalidation === 'rebind' ? 'conversation-b' : 'conversation-a' });
});

it('forks a source that advanced before the native fork at its checkpoint', async () => {
  const { manager } = await createManager();
  const source = (await manager.createTab('conversation-a'))!;
  const clock = testClock();
  source.state.messages = [{ id: 'latest', role: 'assistant', content: 'Done', timestamp: clock().getTime() }];
  const buildForkProviderState = vi.spyOn(provider.history, 'buildForkProviderState');
  const fork = forkRequestFrom(manager, source)(forkContext({
    messages: [...source.state.messages], sourceConversationId: source.conversationId,
  }));
  clock.advance({ seconds: 1 });
  source.state.messages = [...source.state.messages, { id: 'next', role: 'user', content: 'Continue', timestamp: clock().getTime() }];
  choose();
  await fork;
  expect(buildForkProviderState).toHaveBeenCalledTimes(1);
  expect(manager.getAllTabs().some(tab => tab.conversationId === 'forked')).toBe(true);
});

it('revalidates the fork lease after metadata persistence and before target side effects', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab('conversation-a'))!;
  const saving = deferred<void>();
  const saved = deferred<void>();
  vi.mocked(plugin.updateConversation).mockImplementationOnce(async () => { saving.resolve(); await saved.promise; });
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  choose();
  await saving.promise;
  source.session.beginClose();
  saved.resolve();
  await fork;
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getAllTabs()).toEqual([source]);
});

it('aborts when its source rebinds while the real target chooser is open', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab('conversation-a'))!;
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  expect(screen.getByRole('dialog', { name: t('chat.fork.chooseTarget') }).isConnected).toBe(true);
  await manager.openConversation('conversation-b');
  choose('current-tab');
  await fork;
  expect(plugin.createConversation).not.toHaveBeenCalled();
  expect(manager.getActiveTab()?.conversationId).toBe('conversation-b');
});

it('shows a wide fork in the viewer without prompting or retaining a new tab', async () => {
  const { manager, plugin } = await createManager(await createPlugin(), {}, {}, VIEWER_FORKS);
  const source = (await manager.createTab('conversation-a'))!;
  source.state.messages = [{ id: 'latest', role: 'assistant', content: 'Done', timestamp: testClock()().getTime() }];
  await forkRequestFrom(manager, source)(forkContext({
    messages: [...source.state.messages], sourceConversationId: source.conversationId,
  }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(Notice).not.toHaveBeenCalled();
  expect(plugin.deleteConversation).not.toHaveBeenCalled();
  expect(manager.getActiveTab()).toMatchObject({ conversationId: 'forked', lifecycleState: 'provisional' });
  expect(manager.getPersistedState().openTabs.filter(tab => !tab.preview)).toEqual([{ tabId: source.id, conversationId: 'conversation-a' }]);
});

it.each(['new-tab', 'current-tab', 'viewer'] as const)('opens a checkpoint fork in the %s target while its source turn keeps running', async target => {
  const { manager, plugin } = await createManager(await createPlugin(), {}, {}, target === 'viewer' ? VIEWER_FORKS : {});
  const source = (await manager.createTab('conversation-a'))!;
  const turns = source.session.runtime.turns;
  const release = holdResponse(turns);
  try {
    expect(turns.isInFlight).toBe(true);
    const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
    if (target !== 'viewer') choose(target);
    await fork;
    expect(plugin.deleteConversation).not.toHaveBeenCalled();
    expect(manager.getActiveTab()?.conversationId).toBe('forked');
    // The source session keeps its running turn, detached when its tab now shows the fork.
    expect(turns.isInFlight).toBe(true);
    expect(source.session.runtime.isDisposed).toBe(false);
  } finally { await release(); }
});

it('rejects a wide fork if the source shuts down during viewer hydration', async () => {
  const { manager, plugin } = await createManager(await createPlugin(), {}, {}, VIEWER_FORKS);
  const source = (await manager.createTab('conversation-a'))!;
  const hydration = holdHistory(plugin, 'forked');
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  await hydration.started;
  source.session.runtime.beginShutdown();
  hydration.release();
  await fork;
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getAllTabs().some(tab => tab.conversationId === 'forked')).toBe(false);
});

it('deletes a wide fork that cannot be assembled', async () => {
  const { manager, plugin, root } = await createManager(await createPlugin(), {}, {}, VIEWER_FORKS);
  const source = (await manager.createTab())!;
  vi.spyOn(root, 'createDiv').mockImplementationOnce(() => { throw new Error('assembly failed'); });
  await expect(forkRequestFrom(manager, source)(forkContext())).rejects.toThrow('assembly failed');
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
});

it('keeps a forked tab when its post-commit observer throws', async () => {
  const { manager, plugin } = await createManager(await createPlugin(), { onTabCreated: tab => { if (tab.conversationId === 'forked') throw new Error('render failed'); } });
  const source = (await manager.createTab())!;
  const fork = forkRequestFrom(manager, source)(forkContext());
  choose();
  await fork;
  expect(manager.getAllTabs()).toHaveLength(2);
  expect(manager.getActiveTab()?.conversationId).toBe('forked');
  expect(plugin.deleteConversation).not.toHaveBeenCalled();
});

it('deletes a fork when manager destruction wins during provider-state creation', async () => {
  const state = holdProviderState();
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab())!;
  const fork = forkRequestFrom(manager, source)(forkContext());
  choose();
  await state.started;
  await manager.destroy();
  state.release();
  await fork;
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getAllTabs()).toEqual([]);
});

it.each([false, true])('compensates a fork hydrated after its source closes unless the user retained it (retained: %s)', async retainedByUser => {
  let forkTab: AssembledTabRuntime | undefined;
  const { manager, plugin } = await createManager(await createPlugin(), { onActiveTabChanged: (_from, to) => {
    const target = manager.getTab(to!);
    if (target?.conversationId === 'forked') {
      forkTab = target;
      if (retainedByUser) target.session.claimUserOwnership();
    }
  } });
  const retained = (await manager.createTab())!;
  const source = (await manager.createTab('source-conversation'))!;
  const hydration = holdHistory(plugin, 'forked');
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  choose();
  await hydration.started;
  await manager.closeTab(source.id);
  hydration.release();
  await fork;
  expect(forkTab).toBeDefined();
  expect(manager.getAllTabs()).toEqual(retainedByUser ? [retained, forkTab] : [retained]);
  expect(vi.mocked(plugin.deleteConversation).mock.calls).toEqual(retainedByUser ? [] : [['forked']]);
  expect(forkTab!.dom.contentEl.isConnected).toBe(retainedByUser);
});

it('keeps the fork conversation if compensation fails while its presentation remains live', async () => {
  const { manager, plugin, root } = await createManager();
  const source = (await manager.createTab())!;
  const hydration = holdHistory(plugin, 'forked');
  const fork = forkRequestFrom(manager, source)(forkContext());
  choose();
  await hydration.started;
  await manager.closeTab(source.id);
  vi.spyOn(root, 'createDiv').mockImplementationOnce(() => { throw new Error('Replacement assembly failed'); });
  hydration.release();
  await expect(fork).rejects.toThrow('Replacement assembly failed');
  expect(manager.getAllTabs()).toHaveLength(1);
  expect(manager.getActiveTab()?.conversationId).toBe('forked');
  expect(plugin.deleteConversation).not.toHaveBeenCalledWith('forked');
});

it('deletes a current-tab fork when the source closes during its hydration', async () => {
  const { manager, plugin } = await createManager();
  await manager.createTab();
  const source = (await manager.createTab())!;
  const hydration = holdHistory(plugin, 'forked');
  const fork = forkRequestFrom(manager, source)(forkContext());
  choose('current-tab');
  await hydration.started;
  await manager.closeTab(source.id);
  hydration.release();
  await fork;
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getAllTabs().some(tab => tab.conversationId === 'forked')).toBe(false);
});

it('discards an uncommitted fork while its source has a reversible close claim', async () => {
  const { manager, plugin, root } = await createManager();
  const source = (await manager.createTab('source-conversation'))!;
  const hydration = holdHistory(plugin, 'forked');
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  choose('current-tab');
  await hydration.started;
  const replacementError = new Error('Replacement assembly failed');
  const rollingBack = deferred<void>();
  const rollback = deferred<void>();
  const createDiv = root.createDiv.bind(root);
  vi.spyOn(root, 'createDiv').mockImplementationOnce(options => {
    const el = createDiv(options);
    const remove = el.remove.bind(el);
    vi.spyOn(el, 'remove').mockImplementationOnce(async () => { rollingBack.resolve(); await rollback.promise; remove(); });
    vi.spyOn(el, 'createDiv').mockImplementationOnce(() => { throw replacementError; });
    return el;
  });
  const close = manager.discardTab(source.id);
  const closeResult = close.then(() => null, error => error);
  await rollingBack.promise;
  hydration.release();
  await fork;
  rollback.resolve();
  expect(await closeResult).toBe(replacementError);
  expect(manager.getActiveTab()?.conversationId).toBe('source-conversation');
  expect(source.session.runtime.acceptsIntents).toBe(true);
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
});

it('uses the real chooser to replace the current tab', async () => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab())!;
  source.state.messages = [{ id: 'latest', role: 'assistant', content: 'Done', timestamp: testClock()().getTime() }];
  const fork = forkRequestFrom(manager, source)(forkContext({ messages: [...source.state.messages] }));
  choose('current-tab');
  await fork;
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(manager.getActiveTab()).toMatchObject({ id: source.id, conversationId: 'forked' });
  expect(manager.getTabCount()).toBe(1);
  expect(plugin.deleteConversation).not.toHaveBeenCalled();
  expect(Notice).toHaveBeenCalled();
});

it.each(['metadata', 'provider-state'])('deletes a partial fork when %s persistence fails', async failure => {
  const { manager, plugin } = await createManager();
  const source = (await manager.createTab('source-conversation'))!;
  if (failure === 'metadata') vi.mocked(plugin.updateConversation).mockRejectedValueOnce(new Error('fork failed'));
  else vi.spyOn(provider.history, 'buildForkProviderState').mockRejectedValueOnce(new Error('fork failed'));
  const fork = forkRequestFrom(manager, source)(forkContext({ sourceConversationId: source.conversationId }));
  choose();
  await expect(fork).rejects.toThrow('fork failed');
  expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  expect(manager.getAllTabs()).toEqual([source]);
});
