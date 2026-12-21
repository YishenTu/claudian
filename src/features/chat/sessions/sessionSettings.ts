import { type ChatSettings, conversationSelections, getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import {
  normalizeProviderModelSelection,
  resolveConversationModel,
} from '@/core/providers/conversationModel';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderCapabilities, ProviderChatUIConfig } from '@/core/providers/types';
import type { ClaudianSettings, ConversationSelections, ConversationSummary } from '@/core/types';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ChatSessionRuntime, SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import { getSessionProviderId, requireSessionProviderId } from '@/features/chat/sessions/sessionProvider';

/** Presentation only: an unresolved tab owns no provider or execution capabilities. */
const UNRESOLVED_TAB_CAPABILITIES: ProviderCapabilities = {
  providerId: '',
  supportsNativeHistory: false,
  supportsEphemeralSessions: false,
  supportsFork: false,
  supportsProviderCommands: false,
  supportsImageAttachments: false,
  reasoningControl: 'none',
};

const UNRESOLVED_TAB_UI: ProviderChatUIConfig = {
  getModelOptions: () => [],
  ownsModel: () => false,
  supportsReasoningEffort: () => false,
  getReasoningOptions: () => [],
  getDefaultReasoningValue: () => 'off',
  isDefaultModel: () => false,
  applyModelDefaults: () => {},
  normalizeModelVariant: model => model,
};

export type SessionSettingsSnapshot = Record<string, unknown> & {
  model: string;
  effortLevel: string;
  serviceTier: string;
  permissionMode: string;
};

export function getSessionCapabilities(
  tab: Readonly<SessionIdentity>,
  plugin: ChatSessionHost,
): ProviderCapabilities {
  const providerId = getSessionProviderId(tab, plugin);
  return providerId && ProviderRegistry.getRegisteredProviderIds().includes(providerId)
    ? ProviderRegistry.getCapabilities(providerId)
    : UNRESOLVED_TAB_CAPABILITIES;
}

export function getSessionChatUIConfig(
  tab: Readonly<SessionIdentity>,
  plugin: ChatSessionHost,
): ProviderChatUIConfig {
  const providerId = getSessionProviderId(tab, plugin);
  return providerId ? ProviderRegistry.getChatUIConfig(providerId) : UNRESOLVED_TAB_UI;
}

type SettingsOwner = Readonly<SessionIdentity> & Pick<ChatSessionRuntime,
  'draftSelections' | 'identityRevision' | 'admitsConversationOperations'>;

export function getSessionSettingsSnapshot(
  tab: SettingsOwner,
  plugin: ChatSessionHost,
): SessionSettingsSnapshot & ChatSettings {
  const conversation = tab.conversationId ? plugin.getConversationSummary(tab.conversationId) : null;
  const settings = plugin.settings;
  const providerId = conversation?.providerId ?? tab.providerId;
  if (!providerId) return { ...settings, model: tab.draftModel ?? '', reasoning: null };
  const model = getSessionSelectedModel(tab, plugin, settings, conversation);
  const draft = tab.draftSelections?.get(providerId);
  const selectedReasoning = draft?.selectedModel === model ? draft.selectedReasoning : undefined;
  const snapshot = getChatSettingsSnapshot(settings, providerId, model, conversation ?? { ...draft, selectedReasoning });
  // A read before discovery must not erase this model's draft choice. Submit only the validated snapshot.
  tab.draftSelections?.set(providerId, {
    ...conversationSelections(snapshot),
    selectedModel: snapshot.model,
    selectedReasoning: snapshot.reasoning ?? selectedReasoning,
  });
  return snapshot;
}

export async function updateSessionReasoning(
  tab: SettingsOwner,
  plugin: ChatSessionHost,
  reasoning: string,
): Promise<void> {
  await updateSessionProviderSettings(tab, plugin, { selectedReasoning: reasoning });
}

export function getSessionSelectedModel(
  tab: Readonly<SessionIdentity>,
  plugin: ChatSessionHost,
  settings: Readonly<ClaudianSettings> = plugin.settings,
  conversation: ConversationSummary | null = tab.conversationId ? plugin.getConversationSummary(tab.conversationId) : null,
): string | null {
  const providerId = conversation?.providerId ?? tab.providerId;
  if (!providerId) return tab.draftModel;
  if (tab.conversationId === null) {
    return normalizeProviderModelSelection(providerId, settings, tab.draftModel)
      ?? tab.draftModel
      ?? null;
  }

  if (conversation) {
    return resolveConversationModel(settings, providerId, conversation).model;
  }

  return null;
}

export async function updateSessionProviderSettings(
  tab: SettingsOwner,
  plugin: ChatSessionHost,
  patch: ConversationSelections,
): Promise<void> {
  const providerId = requireSessionProviderId(tab, plugin);
  const conversationId = tab.conversationId;
  const revision = tab.identityRevision;
  const model = getSessionSelectedModel(tab, plugin);
  let committed = false;
  await plugin.mutateSettings((settings) => {
    if (!tab.admitsConversationOperations || tab.identityRevision !== revision
      || tab.conversationId !== conversationId
      || getSessionProviderId(tab, plugin) !== providerId
      || getSessionSelectedModel(tab, plugin) !== model) return;
    // Change only the requested defaults. Other selections belong to this conversation.
    const before = getChatSettingsSnapshot(settings, providerId, model);
    const saved = structuredClone(before);
    if (patch.selectedPermissionMode !== undefined) saved.permissionMode = patch.selectedPermissionMode;
    if (patch.selectedServiceTier !== undefined) saved.serviceTier = patch.selectedServiceTier;
    if (patch.selectedReasoning !== undefined) {
      saved.effortLevel = patch.selectedReasoning;
      ProviderRegistry.getChatUIConfig(providerId).applyReasoningSelection?.(before.model, patch.selectedReasoning, saved);
    }
    ProviderSettingsCoordinator.commitProviderSettingsChange(settings, providerId, before, saved);
    committed = true;
  });
  if (!committed) return;
  try {
    if (getSessionProviderId(tab, plugin) !== providerId) return;
    const changes = { ...patch };
    if (changes.selectedReasoning !== undefined && getSessionSelectedModel(tab, plugin) !== model) {
      delete changes.selectedReasoning;
      if (Object.keys(changes).length === 0) return;
    }
    // A draft can become a conversation while the preference write is pending.
    if (tab.conversationId) {
      await plugin.updateConversation(tab.conversationId, changes);
    } else {
      tab.draftSelections?.merge(providerId, {
        ...(changes.selectedReasoning !== undefined && { selectedModel: model ?? undefined }),
        ...changes,
      });
    }
  } finally {
    // Conversations without their own saved choices show these defaults. Wait for this one's write, or it shows its old choice.
    try { plugin.refreshModelControls(providerId); } catch { /* The defaults are already saved. */ }
  }
}
