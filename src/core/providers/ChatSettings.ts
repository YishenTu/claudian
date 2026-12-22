import type { ConversationSelections } from '../types';
import { applyModelToProviderSnapshot } from './conversationModel';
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

function resolveModelReasoning(
  providerId: ProviderId,
  model: string,
  settings: Record<string, unknown>,
  selected: unknown,
): string | undefined {
  const policy = ProviderRegistry.getModelPolicy(providerId);
  const options = policy.getReasoningOptions(model, settings);
  if (!options.length) return undefined;
  if (typeof selected === 'string' && options.some(option => option.value === selected)) return selected;
  if (options.length === 1) return options[0].value;
  // Some policies consult effortLevel when choosing a default. Don't pass another session's effort.
  const preferred = policy.getDefaultReasoningValue(model, { ...settings, model, effortLevel: undefined });
  return options.some(option => option.value === preferred) ? preferred : options[options.length - 1].value;
}

export function getChatSettingsSnapshot<T extends Record<string, unknown>>(
  settings: T,
  providerId: ProviderId,
  model?: string | null,
  selections?: Readonly<ConversationSelections>,
): T & ChatSettings {
  const snapshot = ProviderSettingsCoordinator.getProviderSettingsSnapshot(settings, providerId);
  const policy = ProviderRegistry.getModelPolicy(providerId);
  // Capture the preference before the model restricts the available tiers.
  const tier = selections?.selectedServiceTier ?? (policy.getServiceTierPolicy ? snapshot.serviceTier : 'default');
  applyModelToProviderSnapshot(snapshot, providerId, model);
  const selectedModel = typeof snapshot.model === 'string' ? snapshot.model : '';
  const reasoning = resolveModelReasoning(
    providerId, selectedModel, snapshot, selections?.selectedReasoning ?? snapshot.effortLevel,
  ) ?? null;
  return {
    ...snapshot,
    model: selectedModel,
    reasoning,
    effortLevel: reasoning ?? snapshot.effortLevel,
    permissionMode: resolvePermissionMode(policy.permissionModes, selections?.selectedPermissionMode ?? snapshot.permissionMode),
    serviceTier: typeof tier === 'string' ? tier : 'default',
  };
}
