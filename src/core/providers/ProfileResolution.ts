import type { ProfileSetup } from '@/core/types/Profile';

import { type ChatSettings, getChatSettingsSnapshot } from './ChatSettings';
import { findProviderModelOption } from './conversationModel';
import { ProviderRegistry } from './ProviderRegistry';

export type ProfileResolution =
  | { status: 'available'; setup: ProfileSetup }
  | { status: 'unavailable'; reason: 'provider-disabled' | 'model-unavailable' };

export function profileSetupFromChat(providerId: string, settings: ChatSettings): ProfileSetup {
  const { model, reasoning, permissionMode } = settings;
  return {
    providerId, model, reasoning,
    permissionMode: ProviderRegistry.getModelPolicy(providerId).permissionModes ? permissionMode : null,
  };
}

export function resolveProfile(settings: Readonly<Record<string, unknown>>, profile: ProfileSetup): ProfileResolution {
  const { providerId } = profile;
  if (!ProviderRegistry.getRegisteredProviderIds().includes(providerId) || !ProviderRegistry.isEnabled(providerId, settings)) {
    return { status: 'unavailable', reason: 'provider-disabled' };
  }

  // A catalog can retain a visible model that no longer accepts new sessions.
  const options = ProviderRegistry.getModelPolicy(providerId).getModelOptions(settings);
  const match = (value: string | null) => options.find(option => option.value === value && option.isAvailable !== false);
  const option = match(profile.model) ?? match(findProviderModelOption(providerId, profile.model, settings));
  if (!option) return { status: 'unavailable', reason: 'model-unavailable' };

  const snapshot = getChatSettingsSnapshot(settings, providerId, option.value, {
    selectedReasoning: profile.reasoning ?? undefined,
    selectedPermissionMode: profile.permissionMode ?? undefined,
  });
  // The model's effort options may not have loaded yet. Submission validates the saved choice.
  snapshot.reasoning ??= profile.reasoning;
  return { status: 'available', setup: profileSetupFromChat(providerId, snapshot) };
}
