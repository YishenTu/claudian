import type { ConversationSelections } from '../types';
import { getProviderSettingsSnapshotWithModel } from './conversationModel';
import { resolvePermissionMode } from './permissionModes';
import { ProviderRegistry } from './ProviderRegistry';
import { ProviderSettingsCoordinator } from './ProviderSettingsCoordinator';
import type { ProviderId } from './types';

/** The choices displayed by a chat and submitted with its turns. */
export interface ChatSettings {
  model: string;
  reasoning: string | null;
  permissionMode: string;
  serviceTier: string;
}

export function conversationSelections(settings: ChatSettings): ConversationSelections {
  return {
    selectedReasoning: settings.reasoning ?? undefined,
    selectedPermissionMode: settings.permissionMode,
    selectedServiceTier: settings.serviceTier,
  };
}

export function resolveModelReasoning(
  providerId: ProviderId,
  model: string,
  settings: Record<string, unknown>,
  selected?: unknown,
): string | undefined {
  const policy = ProviderRegistry.getModelPolicy(providerId);
  const options = policy.getReasoningOptions(model, settings);
  if (!options.length) return undefined;
  if (typeof selected === 'string' && options.some(option => option.value === selected)) return selected;
  if (options.length === 1) return options[0].value;
  // Some policies consult effortLevel when choosing a default. Don't pass another session's effort.
  return policy.getDefaultReasoningValue(model, { ...settings, model, effortLevel: undefined });
}

export function getChatSettingsSnapshot<T extends Record<string, unknown>>(
  settings: T,
  providerId: ProviderId,
  model?: string | null,
  selections?: Readonly<ConversationSelections>,
): T & ChatSettings {
  const snapshot = getProviderSettingsSnapshotWithModel(settings, providerId, model);
  const selectedModel = typeof snapshot.model === 'string' ? snapshot.model : '';
  const policy = ProviderRegistry.getModelPolicy(providerId);
  const reasoning = resolveModelReasoning(
    providerId, selectedModel, snapshot, selections?.selectedReasoning ?? snapshot.effortLevel,
  ) ?? null;
  // Keep raw intent even when the model currently offers a different set of tiers.
  const tier = selections?.selectedServiceTier ?? (policy.getServiceTierPolicy
    ? ProviderSettingsCoordinator.getProviderSettingsSnapshot(settings, providerId).serviceTier
    : 'default');
  return {
    ...snapshot,
    model: selectedModel,
    reasoning,
    effortLevel: reasoning ?? snapshot.effortLevel,
    permissionMode: resolvePermissionMode(policy.permissionModes, selections?.selectedPermissionMode ?? snapshot.permissionMode),
    serviceTier: typeof tier === 'string' ? tier : 'default',
  };
}
