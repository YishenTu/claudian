/** @vitest-environment jsdom */
import '@/providers';

import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { waitFor } from '@testing-library/dom';
import { App } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import type { ConversationPersistence } from '@/app/storage/ConversationPersistenceStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ClaudianSettings, Conversation, ConversationMutablePatch, SessionMetadata } from '@/core/types';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';

const sonnet = 'claude-code/claude-sonnet-4-5';
const haiku = 'claude-code/claude-haiku-4-5';
const opus = 'claude-code/claude-opus-4-6';

async function setup() {
  const app = new App();
  Object.assign(app.vault.adapter, { basePath: '/vault' });
  const backend = new FakeSideBackend();
  vi.spyOn(ProviderRegistry, 'createExecutionBackend').mockReturnValue(backend);
  ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({}) });
  let settings: ClaudianSettings = Object.assign(structuredClone(DEFAULT_CLAUDIAN_SETTINGS), {
    model: sonnet, permissionMode: 'normal', effortLevel: 'high', excludedTags: [],
    lastSelectedChatModel: { providerId: 'claude', model: sonnet },
    providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-6'], ['low', 'high']) },
  });
  const records: Conversation[] = ['sender', 'recipient'].map(id => ({
    id, sessionId: null, providerId: 'claude', selectedModel: sonnet, title: id, messages: [],
    createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
  }));
  const stored = new Map<string, SessionMetadata>();
  const saveMetadata = vi.fn<(...args: [SessionMetadata]) => Promise<void>>(async metadata => { stored.set(metadata.id, structuredClone(metadata)); });
  const persistence = {
    metadataReader: { revalidate: vi.fn(), load: vi.fn(), scan: vi.fn() },
    saveMetadata, deleteCurrentMetadata: vi.fn(), assignMetadataToDevice: vi.fn(),
  } as ConversationPersistence;
  const repository = new ConversationRepository({
    persistence, providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings, getVaultPath: () => '/vault', onConversationDeleted: async () => undefined,
  });
  repository.replaceAll(records);
  const pool = createSessionRuntimePool(() => host);
  const refreshModelControls = vi.fn();
  const service = new SessionMessagingService({ getHost: () => host, getActiveConversationId: () => null, refreshModelControls });
  onTestFinished(() => service.dispose());
  const host = await createChatFeatureHost({
    sessionRuntimes: pool, bindSessionTools: id => service.bindSessionTools(id),
    app, settings,
    getConversationSummary: (id: string) => repository.getSummary(id),
    getConversationMetadata: (id: string) => repository.getMetadataSync(id),
    getConversationById: (id: string) => repository.loadHistory(id),
    getConversationList: () => repository.list(), ensureConversationMetadataLoaded: async () => undefined,
    renameConversation: (id: string, title: string) => repository.rename(id, title),
    updateConversation: vi.fn(async (id: string, patch: ConversationMutablePatch) => { await repository.update(id, patch); }),
    executionPersistence: repository,
    projects: createProjectsFake(),
  });
  settings = host.settings;
  const runtime = pool.ensure({ conversationId: 'recipient', providerId: 'claude', draftModel: null });
  const reasoningBefore = getSessionSettingsSnapshot(runtime, host).reasoning;
  const send = (
    choice: { model?: string; reasoning?: string } = { model: haiku, reasoning: 'low' },
    signal = new AbortController().signal,
  ) => service.bindSessionTools('sender').port.send({ sessionId: 'recipient', text: 'Incoming task', ...choice }, signal);
  const pauseWrite = () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    saveMetadata.mockImplementationOnce(async metadata => {
      entered.resolve();
      await release.promise;
      stored.set(metadata.id, structuredClone(metadata));
    });
    return { entered: entered.promise, release: () => release.resolve() };
  };
  const waitForSend = () => waitFor(() => expect(runtime.mailbox!.hasPending || vi.mocked(host.updateConversation).mock.calls.length > 0 || refreshModelControls.mock.calls.length > 0).toBe(true));
  return { host, repository, runtime, backend, refreshModelControls, saveMetadata, stored, send, pauseWrite, waitForSend, reasoningBefore };
}

afterEach(() => { ProviderWorkspaceRegistry.clear(); vi.restoreAllMocks(); });

it('does not reject a committed switch when its presentation refresh throws', async () => {
  const h = (await setup());
  h.refreshModelControls.mockImplementation(() => { throw new Error('View closed'); });
  await expect(h.send()).resolves.toEqual({ sessionId: 'recipient', title: 'recipient', provider: 'claude', status: 'started' });
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(h.backend.latest.requests[0].configuration).toMatchObject({ model: haiku, reasoning: 'low' });
  h.backend.latest.complete();
  await h.runtime.turns.drain();
  expect(h.stored.get('recipient')).toMatchObject({ selectedModel: haiku, selectedReasoning: 'low' });
});

it('persists a native permission change alongside a reasoning-only session message', async () => {
  const h = await setup();
  const first = h.backend.nextRequest(() => true);
  await h.send({ reasoning: 'low' });
  expect((await first).configuration).toMatchObject({ reasoning: 'low', permissionMode: 'manual' });
  h.backend.latest.emitOutput({
    type: 'permission_mode_changed', permissionMode: 'yolo',
    snapshot: { providerId: 'claude', revision: 1, status: 'executing' },
  });
  h.backend.latest.complete();
  await h.runtime.turns.drain();
  expect(h.stored.get('recipient')).toMatchObject({ selectedPermissionMode: 'yolo', selectedReasoning: 'low' });
});

it('rejects a send whose model write fails without switching reasoning or delivering', async () => {
  const h = (await setup());
  h.saveMetadata.mockRejectedValueOnce(new Error('Disk unavailable'));
  await expect(h.send()).rejects.toThrow('Disk unavailable');
  expect(h.repository.getSummary('recipient')?.selectedModel).toBe(sonnet);
  expect(getSessionSettingsSnapshot(h.runtime, h.host).reasoning).toBe(h.reasoningBefore);
  expect(h.runtime.mailbox!.hasPending).toBe(false);
  expect(h.backend.sessions).toHaveLength(0);
  expect(h.refreshModelControls).not.toHaveBeenCalled();
});

it('keeps a committed switch but delivers nothing when the send is cancelled during its model write', async () => {
  const h = (await setup());
  const write = h.pauseWrite();
  const cancellation = new AbortController();
  const sending = h.send({ model: haiku }, cancellation.signal);
  await write.entered;
  cancellation.abort();
  write.release();
  await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
  expect(h.repository.getSummary('recipient')?.selectedModel).toBe(haiku);
  expect(h.runtime.mailbox!.hasPending).toBe(false);
  expect(h.backend.sessions).toHaveLength(0);
});

it('keeps a committed switch but delivers nothing when the send is cancelled as model controls refresh', async () => {
  const h = await setup();
  const cancellation = new AbortController();
  h.refreshModelControls.mockImplementationOnce(() => cancellation.abort());
  await expect(h.send({ model: haiku }, cancellation.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(h.repository.getSummary('recipient')?.selectedModel).toBe(haiku);
  expect(h.runtime.mailbox!.hasPending).toBe(false);
  expect(h.backend.sessions).toHaveLength(0);
});

it.each([{ model: opus }, { model: sonnet, reasoning: 'low' }])('honors an explicit $model after a pending user model choice', async choice => {
  const h = (await setup());
  const write = h.pauseWrite();
  const selecting = h.repository.update('recipient', { selectedModel: haiku });
  await write.entered;
  const sending = h.send(choice);
  try { await h.waitForSend(); } finally { write.release(); }
  await selecting;
  await expect(sending).resolves.toMatchObject({ sessionId: 'recipient', status: 'started' });
  expect(h.stored.get('recipient')?.selectedModel).toBe(choice.model);
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(h.backend.latest.requests[0].configuration).toMatchObject(choice);
  h.backend.latest.complete();
  await h.runtime.turns.drain();
});

it('uses the recipient model default when its stored effort disappears, even after another session picks Low', async () => {
  const h = await setup();
  await h.repository.update('recipient', { selectedReasoning: 'retired' });
  await h.host.mutateSettings(settings => { settings.savedProviderEffort.claude = 'low'; });
  expect(getSessionSettingsSnapshot(h.runtime, h.host).reasoning).toBe('high');
});
