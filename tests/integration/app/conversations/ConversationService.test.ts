import { isDeepStrictEqual } from 'node:util';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationService } from '@/app/conversations/ConversationService';
import { PinnedLinkedContentPathCoordinator } from '@/app/settings/PinnedLinkedContentPathCoordinator';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage, Conversation, ConversationMutablePatch } from '@/core/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

const created = testDate({ hours: -2 }).getTime();
const userMessage: ChatMessage = { id: 'user-1', role: 'user', content: 'Plan the launch', timestamp: created };
const reply: ChatMessage = { id: 'assistant-1', role: 'assistant', content: 'Working', timestamp: created };

function fixture() {
  const conversation: Conversation = {
    id: 'session', providerId: 'claude', title: 'Launch plan', sessionId: 'native-session',
    createdAt: created, lastActivityAt: created, messages: [userMessage, reply], isPinned: false,
  };
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => '/vault',
    persistence: {
      metadataReader: {} as never,
      saveMetadata: vi.fn().mockResolvedValue(undefined),
      deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
      assignMetadataToDevice: vi.fn().mockResolvedValue(undefined),
    },
    onConversationDeleted: async () => undefined,
  });
  repository.replaceAll([conversation]);
  const onConversationListChanged = vi.fn();
  const service = new ConversationService({
    repository,
    sessionMetadata: {} as never,
    pinnedLinkedContentPaths: new PinnedLinkedContentPathCoordinator(new SettingsCoordinator(settings, async () => undefined)),
    nativeSessionArchives: { sync: async () => undefined },
    onConversationListChanged,
  });
  return { conversation, onConversationListChanged, repository, service, settings };
}

it.each([false, true])('orders a rename before deletion of its destination (folder %s)', async folder => {
  const { repository, service, settings } = fixture();
  const suffix = folder ? '/Note.md' : '';
  const { id } = await service.createConversation({ linkedContentPath: 'Old' + suffix });
  await service.setLinkedContentPinned('Old' + suffix, true);
  await service.setLinkedContentPinned('Older', true);
  await Promise.all([
    service.applyVaultRename('Old', 'Next', folder),
    service.applyVaultDeletion('Next', folder),
  ]);
  expect(repository.getMetadataSync(id)?.linkedContentPath).toBe('Next' + suffix);
  expect(settings.pinnedLinkedContentPaths).toEqual(['Older']);
});

const progress: ConversationMutablePatch = {
  // A streaming reply grows in place: the transcript changes, its message count does not.
  messages: [userMessage, { ...reply, content: 'Working on the launch plan' }],
  usage: { inputTokens: 1200, contextWindow: 200_000, contextTokens: 1200, percentage: 1 },
};

it.each<{ change: string; patch: ConversationMutablePatch; published: boolean }>([
  { change: 'transcript progress and usage', patch: progress, published: false },
  { change: 'nothing', patch: {}, published: false },
  { change: 'last activity', patch: { lastActivityAt: testDate().getTime() }, published: true },
  { change: 'title', patch: { title: 'Launch checklist' }, published: true },
  // Session lists show no message count or preview, so a new or edited message is not a list change.
  { change: 'a new message', patch: { messages: [userMessage, reply, { ...reply, id: 'assistant-2' }] }, published: false },
  { change: 'the first prompt', patch: { messages: [{ ...userMessage, content: 'Plan the release' }, reply] }, published: false },
  { change: 'title generation', patch: { titleGenerationStatus: 'pending' }, published: true },
  { change: 'session reference', patch: { sessionId: null }, published: true },
])('publishes a list change for an update of $change only when the list projection changes', async ({ patch, published }) => {
  const { onConversationListChanged, repository, service } = fixture();
  const before = repository.list();

  await service.updateConversation('session', patch);

  expect(isDeepStrictEqual(repository.list(), before)).toBe(!published);
  expect(onConversationListChanged).toHaveBeenCalledTimes(published ? 1 : 0);
});
