import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ClaudianSettings } from '@/core/types';
import { buildChatExecutionConfiguration } from '@/features/chat/execution/chatExecutionConfiguration';
import { getSessionSettingsSnapshot, updateSessionProviderSettings, updateSessionReasoning } from '@/features/chat/sessions/sessionSettings';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { CodexExecutionBackend } from '@/providers/codex/execution/CodexExecutionBackend';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { codexChatUIConfig } from '@/providers/codex/ui/CodexChatUIConfig';
import { deepseekProviderRegistration } from '@/providers/deepseek/registration';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration, deepseekProviderRegistration]);

const mockNative = new CodexRuntimeHarness();
vi.mock('cross-spawn', () => ({ default: vi.fn(() => mockNative.createProcess()) }));

const ULTRAFAST_ONLY_NO_DEFAULT = 'gpt-6.2-ultrafast-only';
const ULTRAFAST_ONLY_WITH_DEFAULT = 'gpt-6.2-ultrafast-default';
const FAST_MODEL = TEST_CODEX_MODEL;

let sharedVault: DesktopVault;

beforeAll(async () => {
  sharedVault = await DesktopVault.create();
});

afterAll(async () => {
  await sharedVault.dispose();
});

async function createSessionStore(settings: Partial<ClaudianSettings>) {
  const store = new ConversationPersistenceStore(sharedVault.files, `device-${'a'.repeat(64)}`);
  let repository: ConversationRepository;
  const chatHost = await createChatFeatureHost({
    settings,
    getConversationSummary: id => repository.getSummary(id),
    getConversationById: id => repository.loadHistory(id),
    updateConversation: async (id, patch) => { await repository.update(id, patch); },
  });
  const openRepository = () => new ConversationRepository({
    providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator,
    getSettings: () => chatHost.settings, getVaultPath: () => sharedVault.root,
    persistence: store, onConversationDeleted: async () => undefined,
  });
  repository = openRepository();
  const reopen = async (id: string) => {
    repository = openRepository();
    const record = await store.metadataReader.load(id);
    assert.isNotNull(record);
    await repository.adoptStoredMetadata([record]);
    return {
      conversationId: id, providerId: record.metadata.providerId ?? null, draftModel: null,
      identityRevision: 1, admitsConversationOperations: true, draftSelections: undefined,
    };
  };
  return { chatHost, store, repository, reopen };
}

async function createCodexFixture(savedServiceTier: string, initialModel: string) {
  mockNative.reset();
  mockNative.autoReconcile = true;
  const baseFastModel = TEST_CODEX_CATALOG.find(model => model.model === FAST_MODEL)!;
  const discoveredModels = [
    {
      ...baseFastModel,
      model: ULTRAFAST_ONLY_NO_DEFAULT,
      displayName: 'GPT-6.2 Ultrafast Only',
      serviceTiers: [{ id: 'ultrafast', name: 'Ultrafast', description: 'Lowest latency' }],
      defaultServiceTier: null,
    },
    {
      ...baseFastModel,
      model: ULTRAFAST_ONLY_WITH_DEFAULT,
      displayName: 'GPT-6.2 Ultrafast Default',
      serviceTiers: [{ id: 'ultrafast', name: 'Ultrafast', description: 'Lowest latency' }],
      defaultServiceTier: 'ultrafast',
    },
    ...TEST_CODEX_CATALOG,
  ];

  const codexConfig = {
    enabled: true,
    discoveredModels,
    environmentVariables: `HOME=${sharedVault.root}\nUSERPROFILE=${sharedVault.root}`,
  };
  const sharedSettings = {
    settingsProvider: 'codex' as const,
    model: `openai-codex/${initialModel}`,
    effortLevel: 'high',
    permissionMode: 'yolo',
    serviceTier: savedServiceTier,
    savedProviderModel: { codex: `openai-codex/${initialModel}` },
    savedProviderEffort: { codex: 'high' },
    savedProviderPermissionMode: { codex: 'yolo' },
    savedProviderServiceTier: { codex: savedServiceTier },
    providerConfigs: { codex: codexConfig },
  };

  const { chatHost, store, repository, reopen } = await createSessionStore(sharedSettings);
  const providerFixture = await createProviderHostFixture({
    vault: sharedVault,
    overrides: { getResolvedProviderCliPath: async () => '/native/codex' },
    settings: sharedSettings,
  });
  const runtimeHost = providerFixture.host.getRuntimeHost('codex');
  const codexRuntime = new CodexAppServerRuntime(runtimeHost, () => undefined);
  const backend = new CodexExecutionBackend(runtimeHost, () => codexRuntime);

  const tab = {
    conversationId: null,
    providerId: 'codex' as const,
    draftModel: `openai-codex/${initialModel}` as string | null,
    identityRevision: 1,
    admitsConversationOperations: true,
    draftSelections: new Map(),
  };

  let turnCount = 0;
  const submitTurn = async (targetTab = tab) => {
    const snapshot = getSessionSettingsSnapshot(targetTab, chatHost);
    const session = backend.createSession({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
      workingDirectory: '/vault',
      interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() },
    });
    try {
      const run = session.execute({
        input: [{ type: 'text', text: 'ping' }],
        configuration: buildChatExecutionConfiguration(snapshot, {
          kind: 'explicit',
          purpose: 'title',
          instructions: 'Be concise.',
        }),
        toolPolicy: { kind: 'provider-default' },
        signal: new AbortController().signal,
      });
      const events = (async () => {
        const collected: unknown[] = [];
        for await (const event of run.events) collected.push(event);
        return collected;
      })();
      const process = await mockNative.waitForRequest('turn/start', 0, ++turnCount);
      const turnStart = process.requests.filter(rpc => rpc.method === 'turn/start')[turnCount - 1]!;
      const threadId = String(turnStart.params?.threadId ?? 'thread-1');
      process.notify('turn/completed', {
        threadId,
        turn: { ...process.turns.get(threadId), status: 'completed' },
      });
      await events;
      return {
        snapshot,
        wireServiceTier: turnStart.params?.serviceTier,
      };
    } finally {
      await session.dispose();
    }
  };

  const dispose = async () => {
    await codexRuntime.dispose();
  };

  return { chatHost, tab, submitTurn, dispose, repository, reopen, store };
}

describe('Codex session service-tier initialization and wire resolution', () => {
  it('seeds a fresh tab from the saved provider preference so switching models does not lose it', async () => {
    const fixture = await createCodexFixture('priority', ULTRAFAST_ONLY_WITH_DEFAULT);
    try {
      // Fresh tab opens on an Ultrafast-default model.
      const onUltrafastModel = await fixture.submitTurn();
      expect(codexChatUIConfig.getServiceTierToggle!(onUltrafastModel.snapshot)?.selection).toMatchObject({
        kind: 'accelerated',
        option: { value: 'ultrafast' },
      });
      expect(onUltrafastModel.wireServiceTier).toBe('ultrafast');

      // Switching to a Fast-capable model (no catalog default) still uses saved Fast ('priority').
      fixture.tab.draftModel = `openai-codex/${FAST_MODEL}`;
      const onFastModel = await fixture.submitTurn();
      expect(codexChatUIConfig.getServiceTierToggle!(onFastModel.snapshot)?.selection).toMatchObject({
        kind: 'accelerated',
        option: { value: 'priority' },
      });
      expect(onFastModel.wireServiceTier).toBe('priority');
    } finally {
      await fixture.dispose();
    }
  });

  it('keeps an unsupported tier selection unset on the wire rather than turning it into explicit Standard', async () => {
    const fastSelection = await createCodexFixture('priority', FAST_MODEL);
    try {
      // Initialize on Fast-capable model, then switch to Ultrafast-only model with no default.
      expect(codexChatUIConfig.getServiceTierToggle!(getSessionSettingsSnapshot(fastSelection.tab, fastSelection.chatHost))?.selection)
        .toMatchObject({ kind: 'accelerated', option: { value: 'priority' } });

      fastSelection.tab.draftModel = `openai-codex/${ULTRAFAST_ONLY_NO_DEFAULT}`;
      const afterSwitch = await fastSelection.submitTurn();
      expect(codexChatUIConfig.getServiceTierToggle!(afterSwitch.snapshot)?.selection).toMatchObject({
        kind: 'standard',
      });
      expect(afterSwitch.wireServiceTier).toBeNull();

      // Explicitly choosing Standard persists 'default' even when the model already displays Standard,
      // so a fresh tab on the same model sends explicit 'default' on the wire.
      await updateSessionProviderSettings(fastSelection.tab, fastSelection.chatHost, { selectedServiceTier: 'default' });
      expect(fastSelection.chatHost.settings.savedProviderServiceTier.codex).toBe('default');
      const freshTab = {
        conversationId: null,
        providerId: 'codex' as const,
        draftModel: `openai-codex/${ULTRAFAST_ONLY_NO_DEFAULT}` as string | null,
        identityRevision: 1,
        admitsConversationOperations: true,
        draftSelections: new Map(),
      };
      const freshResult = await fastSelection.submitTurn(freshTab);
      expect(freshResult.wireServiceTier).toBe('default');
    } finally {
      await fastSelection.dispose();
    }
  });

  it('drops stale saved service tiers on fresh sessions for providers without a service-tier policy', async () => {
    const host = await createChatFeatureHost({
      settings: {
        settingsProvider: 'claude',
        model: '',
        effortLevel: 'high',
        serviceTier: 'priority',
        savedProviderModel: {},
        savedProviderEffort: { claude: 'high' },
        savedProviderServiceTier: { claude: 'priority' },
        providerConfigs: {
          claude: {
            ...claudeCatalogFixture(['claude-sonnet-4-5'], ['low', 'high']),
            visibleModels: [],
          },
        },
      },
    });
    const tab = {
      conversationId: null,
      providerId: 'claude' as const,
      draftModel: null as string | null,
      identityRevision: 1,
      admitsConversationOperations: true,
      draftSelections: new Map(),
    };

    // Even before a model is available, a provider without a service-tier policy projects 'default'.
    expect(getSessionSettingsSnapshot(tab, host).serviceTier).toBe('default');

    tab.draftModel = 'claude-code/claude-sonnet-4-5';
    expect(getSessionSettingsSnapshot(tab, host).serviceTier).toBe('default');
  });
});

it('reopens the session with its own choices after a different session changes defaults', async () => {
  const fixture = await createCodexFixture('default', FAST_MODEL);
  onTestFinished(fixture.dispose);
  const { chatHost, repository, reopen } = fixture;
  const first = await repository.create({ providerId: 'codex' });
  const second = await repository.create({ providerId: 'codex' });
  const owner = { ...fixture.tab, conversationId: first.id, draftModel: null, draftSelections: undefined };
  await updateSessionProviderSettings(owner, chatHost, { selectedPermissionMode: 'normal', selectedServiceTier: 'priority' });
  await updateSessionReasoning(owner, chatHost, 'low');
  const other = { ...owner, conversationId: second.id };
  await updateSessionProviderSettings(other, chatHost, { selectedPermissionMode: 'yolo', selectedServiceTier: 'default' });
  await updateSessionReasoning(other, chatHost, 'high');
  expect(getSessionSettingsSnapshot(await reopen(first.id), chatHost)).toMatchObject({
    permissionMode: 'normal', serviceTier: 'priority', reasoning: 'low',
  });
});

it('replaces effort on model switch while retaining the tier preference across reload', async () => {
  const fixture = await createCodexFixture('priority', FAST_MODEL);
  onTestFinished(fixture.dispose);
  const { repository, chatHost, reopen, store } = fixture;
  const { id } = await repository.create({ providerId: 'codex', selectedReasoning: 'low' });
  await repository.update(id, { selectedModel: 'openai-codex/gpt-5.4-mini' });
  expect((await store.metadataReader.load(id))?.metadata).toMatchObject({
    selectedReasoning: 'medium', selectedServiceTier: 'priority',
  });
  await repository.update(id, { selectedModel: `openai-codex/${FAST_MODEL}` });
  expect(getSessionSettingsSnapshot(await reopen(id), chatHost)).toMatchObject({
    reasoning: 'high', serviceTier: 'priority',
  });
});

it.each(['retired', { invalid: true }])('fails closed on invalid stored choices (%j)', async invalid => {
  const fixture = await createCodexFixture('default', FAST_MODEL);
  onTestFinished(fixture.dispose);
  const { repository, chatHost, reopen, store } = fixture;
  const { id } = await repository.create({ providerId: 'codex' });
  const record = await store.metadataReader.load(id);
  assert.isNotNull(record);
  await store.saveMetadata({
    ...record.metadata, selectedPermissionMode: invalid as string, selectedReasoning: invalid as string,
  }, 'device');
  await updateSessionReasoning(fixture.tab, chatHost, 'low');
  expect(getSessionSettingsSnapshot(await reopen(id), chatHost)).toMatchObject({
    permissionMode: 'normal', reasoning: 'high',
  });
});

it('seeds legacy choices once without writing on load or hydration, then saves them on the next edit', async () => {
  const fixture = await createCodexFixture('priority', FAST_MODEL);
  onTestFinished(fixture.dispose);
  const { repository, chatHost, reopen, store } = fixture;
  const { id } = await repository.create({ providerId: 'codex' });
  const record = await store.metadataReader.load(id);
  assert.isNotNull(record);
  const legacy = record.metadata;
  delete legacy.selectedReasoning;
  delete legacy.selectedPermissionMode;
  delete legacy.selectedServiceTier;
  await store.saveMetadata(legacy);
  const writes = vi.spyOn(store, 'saveMetadata');
  const tab = await reopen(id);
  expect(getSessionSettingsSnapshot(tab, chatHost).reasoning).toBe('high');
  await chatHost.getConversationById(id);
  expect(writes).not.toHaveBeenCalled();
  await updateSessionReasoning(fixture.tab, chatHost, 'low');
  await chatHost.updateConversation(id, { title: 'Edited' });
  expect((await store.metadataReader.load(id))?.metadata).toMatchObject({
    selectedReasoning: 'high', selectedPermissionMode: 'yolo', selectedServiceTier: 'priority',
  });
});

it('seeds legacy sessions by model within each batch and resolves missing effort alongside stored choices', async () => {
  const fixture = await createCodexFixture('priority', FAST_MODEL);
  onTestFinished(fixture.dispose);
  const { repository, chatHost, store } = fixture;
  const { id } = await repository.create({ providerId: 'codex' });
  const record = await store.metadataReader.load(id);
  assert.isNotNull(record);
  const legacy = record.metadata;
  delete legacy.selectedReasoning;
  delete legacy.selectedPermissionMode;
  delete legacy.selectedServiceTier;
  const scan = repository.beginMetadataScan();
  scan.publishBatch([
    { ...record, metadata: { ...legacy, id: 'fast' } },
    { ...record, metadata: { ...legacy, id: 'mini', selectedModel: 'openai-codex/gpt-5.4-mini' } },
    { ...record, metadata: { ...legacy, id: 'another-fast', selectedPermissionMode: 'normal' } },
  ]);
  await updateSessionReasoning(fixture.tab, chatHost, 'low');
  scan.publishBatch([
    { ...record, metadata: { ...legacy, id: 'later' } },
    { ...record, metadata: { ...legacy, id: 'partial', selectedPermissionMode: 'normal', selectedServiceTier: 'default' } },
  ]);

  expect(repository.getSummary('fast')).toMatchObject({ selectedReasoning: 'high', selectedPermissionMode: 'yolo' });
  expect(repository.getSummary('mini')?.selectedReasoning).toBe('medium');
  expect(repository.getSummary('another-fast')).toMatchObject({ selectedReasoning: 'high', selectedPermissionMode: 'normal' });
  expect(repository.getSummary('later')?.selectedReasoning).toBe('low');
  expect(getSessionSettingsSnapshot({
    ...fixture.tab, conversationId: 'partial', draftModel: null, draftSelections: undefined,
  }, chatHost)).toMatchObject({ reasoning: 'low', permissionMode: 'normal', serviceTier: 'default' });
});

it('saves missing effort for the recovered model and keeps an explicit choice', async () => {
  const first = 'deepseek:native/a';
  const recovered = 'deepseek:native/b';
  const { repository, chatHost, store, reopen } = await createSessionStore({
    settingsProvider: 'deepseek', model: first, savedProviderModel: { deepseek: first },
    providerConfigs: { deepseek: {
      enabled: true, visibleModels: [first, recovered],
      discoveredModels: ['a', 'b'].map(id => ({
        provider: 'native', id, label: id, reasoning: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      })),
      preferredReasoningByModel: { [first]: 'high', [recovered]: 'low' },
    } },
  });
  const history = ProviderRegistry.getConversationHistoryService('deepseek');
  const recovery = vi.spyOn(history, 'recoverConversationModelSelection').mockResolvedValue(recovered);
  onTestFinished(() => { recovery.mockRestore(); });
  const time = testDate().getTime();
  const metadata = {
    id: 'legacy', providerId: 'deepseek', title: 'Legacy', sessionId: 'native', createdAt: time, lastActivityAt: time,
  };
  await repository.adoptStoredMetadata([
    { metadata, source: 'device', needsMigration: false },
    { metadata: { ...metadata, id: 'explicit', selectedReasoning: 'high' }, source: 'device', needsMigration: false },
  ]);
  const tab = {
    conversationId: metadata.id, providerId: 'deepseek', draftModel: null,
    admitsConversationOperations: true, identityRevision: 1, draftSelections: undefined,
  };
  expect(getSessionSettingsSnapshot(tab, chatHost)).toMatchObject({ model: first, reasoning: 'high' });
  expect(repository.getSummary(metadata.id)?.selectedReasoning).toBeUndefined();
  await repository.recoverMissingSelectedModels();
  expect((await store.metadataReader.load(metadata.id))?.metadata).toMatchObject({
    selectedModel: recovered, selectedReasoning: 'low',
  });
  expect(getSessionSettingsSnapshot(tab, chatHost)).toMatchObject({ model: recovered, reasoning: 'low' });
  expect((await store.metadataReader.load('explicit'))?.metadata).toMatchObject({
    selectedModel: recovered, selectedReasoning: 'high',
  });
  expect(getSessionSettingsSnapshot(await reopen(metadata.id), chatHost).reasoning).toBe('low');
});

it('persists the effort of a model inferred from usage when native history is absent', async () => {
  const { repository, store, dispose } = await createCodexFixture('priority', FAST_MODEL);
  onTestFinished(dispose);
  const time = testDate().getTime();
  const id = 'usage-only';
  await repository.adoptStoredMetadata([{
    source: 'device', needsMigration: false,
    metadata: {
      id, providerId: 'codex', title: 'Usage', sessionId: null, createdAt: time, lastActivityAt: time,
      usage: { model: 'gpt-5.4-mini', inputTokens: 1, contextWindow: 0, contextTokens: 1, percentage: 0 },
    },
  }]);
  await repository.ensureReconciled(id);
  expect((await store.metadataReader.load(id))?.metadata).toMatchObject({
    selectedModel: 'openai-codex/gpt-5.4-mini', selectedReasoning: 'medium',
  });
});
