import '@/providers';

import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { SessionMetadataLoader } from '@/app/conversations/SessionMetadataLoader';
import { RoleService } from '@/app/roles/RoleService';
import { RoleStore } from '@/app/roles/RoleStore';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { getDeviceSessionsPath } from '@/core/bootstrap/storagePaths';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderConversationHistoryService, ProviderId } from '@/core/providers/types';
import type { ChatMessage } from '@/core/types';

const deviceKey = `device-${'b'.repeat(64)}`;
const devicePath = getDeviceSessionsPath(deviceKey);

let vault: DesktopVault;
let persistence: ConversationPersistenceStore;
let roles: RoleService;

function makeHistoryCatalog(
  byProvider: Partial<Record<ProviderId, (sessionId: string | null) => ChatMessage[]>>,
) {
  return {
    getRegisteredProviderIds: () => ProviderRegistry.getRegisteredProviderIds(),
    getConversationHistoryService(providerId: ProviderId): ProviderConversationHistoryService {
      const base = ProviderRegistry.getConversationHistoryService(providerId);
      const loader = byProvider[providerId];
      if (!loader) return base;
      return {
        ...base,
        hydrateConversationHistory: async (input) => ({
          messages: loader(input.sessionId),
        }),
      };
    },
  };
}

beforeEach(async () => {
  vault = await DesktopVault.create();
  persistence = new ConversationPersistenceStore(vault.files, deviceKey);
  const roleStore = new RoleStore(vault.files);
  roles = new RoleService([], { store: roleStore });
});

afterEach(async () => {
  await vault.dispose();
});

test('archives native segments on cross-CLI switch, avoids ghost segments on unused switches, and stitches multi-segment history', async () => {
  const createdRole = await roles.create({
    id: 'role-planner',
    name: 'Planner',
    description: 'Plans bar workflows',
    instructions: 'Keep costs explicit.',
    providerId: 'claude',
    model: 'sonnet',
  });
  const reviewerRole = await roles.create({
    id: 'role-auditor',
    name: 'Auditor',
    description: 'Audits numbers',
    instructions: 'Verify totals.',
    providerId: 'codex',
    model: 'openai-codex/gpt-5.5',
  });

  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const baseTime = testDate().getTime();
  const providers = makeHistoryCatalog({
    claude: (sessionId) => sessionId === 'claude-sess-1' ? [
      {
        id: 'dup-id',
        role: 'user',
        content: 'Draft bar opening plan',
        timestamp: baseTime,
        userMessageId: 'claude-user-ckpt-1',
        treeBranches: ['claude-user-ckpt-1'],
      },
      {
        id: 'a-seg-0',
        role: 'assistant',
        content: 'Initial bar opening plan',
        timestamp: baseTime + 100,
        assistantMessageId: 'claude-asst-ckpt-1',
      },
    ] : [],
    codex: (sessionId) => sessionId === 'codex-thread-2' ? [
      {
        id: 'dup-id',
        role: 'user',
        content: 'Audit ingredient margins',
        timestamp: baseTime + 500,
        userMessageId: 'codex-user-ckpt-2',
      },
      {
        id: 'a-seg-1',
        role: 'assistant',
        content: 'Audited margin breakdown',
        timestamp: baseTime + 600,
        assistantMessageId: 'codex-asst-ckpt-2',
      },
    ] : [],
  });

  const repository = new ConversationRepository({
    providers,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => vault.root,
    persistence,
    roles,
    onConversationDeleted: async () => undefined,
  });

  const created = await repository.create({
    providerId: 'claude',
    selectedModel: 'sonnet',
    roleId: createdRole.id,
  });
  await repository.update(created.id, {
    sessionId: 'claude-sess-1',
    providerState: { providerSessionId: 'claude-sess-1' },
  });

  // Switch Claude -> OpenCode without running a turn yet.
  const firstSwitch = await repository.switchProvider(created.id, {
    providerId: 'opencode',
    selectedModel: 'kimi-k3.1',
  });
  expect(firstSwitch?.providerId).toBe('opencode');
  expect(firstSwitch?.sessionId).toBeNull();
  expect(firstSwitch?.segments).toHaveLength(1);
  expect(firstSwitch?.segments?.[0]).toMatchObject({
    providerId: 'claude',
    sessionId: 'claude-sess-1',
    selectedModel: 'sonnet',
    roleId: createdRole.id,
  });

  // Switching again before OpenCode created a native session must NOT append an empty ghost segment.
  const secondSwitch = await repository.switchProvider(created.id, {
    providerId: 'codex',
    selectedModel: 'openai-codex/gpt-5.5',
    roleId: reviewerRole.id,
  });
  expect(secondSwitch?.providerId).toBe('codex');
  expect(secondSwitch?.segments).toHaveLength(1);
  expect(secondSwitch?.roleId).toBe(reviewerRole.id);

  // Simulate Codex completing its first turn with a native thread id.
  await repository.update(created.id, {
    sessionId: 'codex-thread-2',
    providerState: { threadId: 'codex-thread-2' },
  });

  // Reload from SessionStorage into a fresh repository via SessionMetadataLoader.
  const reloadedMeta = JSON.parse(await vault.read(`${devicePath}/${created.id}.meta.json`)) as { segments?: unknown[] };
  expect(reloadedMeta.segments).toHaveLength(1);

  const reloadedRepo = new ConversationRepository({
    providers,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => vault.root,
    persistence,
    roles,
    onConversationDeleted: async () => undefined,
  });
  const loader = new SessionMetadataLoader({
    sessions: persistence.metadataReader,
    conversations: reloadedRepo,
    isUnloading: () => false,
    whenLayoutReady: cb => cb(),
    onConversationListChanged: () => undefined,
  });
  await loader.ensureLoaded([created.id]);

  const hydrated = await reloadedRepo.loadHistory(created.id, { forSession: true });
  expect(hydrated).not.toBeNull();
  expect(hydrated!.messages).toHaveLength(4);
  expect(hydrated!.messages[0]).toMatchObject({
    id: 'dup-id',
    segmentIndex: 0,
    responderProviderId: 'claude',
    responderModel: 'sonnet',
    responderRoleId: createdRole.id,
  });
  expect(hydrated!.messages[0].userMessageId).toBeUndefined();
  expect(hydrated!.messages[0].treeBranches).toBeUndefined();
  expect(hydrated!.messages[1].assistantMessageId).toBeUndefined();

  expect(hydrated!.messages[2]).toMatchObject({
    id: 'seg-1-dup-id',
    segmentIndex: 1,
    responderProviderId: 'codex',
    responderModel: 'openai-codex/gpt-5.5',
    responderRoleId: reviewerRole.id,
    userMessageId: 'codex-user-ckpt-2',
  });
  expect(hydrated!.messages[3]).toMatchObject({
    id: 'a-seg-1',
    segmentIndex: 1,
    responderProviderId: 'codex',
    assistantMessageId: 'codex-asst-ckpt-2',
  });
});
