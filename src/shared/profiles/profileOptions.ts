import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { profileSetupFromChat, resolveProfile } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderUIOption } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import type { ProfileSetup } from '@/core/types/Profile';
import { t } from '@/i18n/i18n';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';

export function profileModels(settings: Readonly<ClaudianSettings>) {
  return getProviderPickerModelOptions(() => settings).filter(model => model.isAvailable !== false);
}

export function profileModelLabel({ label, group }: ProviderUIOption, providerLabel?: string): string {
  const upstream = group?.trim();
  if (!upstream || [providerLabel, label].some(text => text?.toLowerCase().includes(upstream.toLowerCase()))) {
    return label;
  }
  return `${upstream}/${label}`;
}

export function describeProfile(
  settings: Readonly<ClaudianSettings>,
  profile: ProfileSetup,
  models: readonly ProviderUIOption[],
) {
  const { providerId } = profile;
  const registered = ProviderRegistry.getRegisteredProviderIds().includes(providerId);
  const icon = registered ? ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.() : null;
  const result = resolveProfile(settings, profile);
  if (result.status === 'unavailable') {
    const reason = result.reason === 'provider-disabled' ? t('settings.profiles.disabled') : t('chat.modelPicker.unavailable');
    return { icon, detail: `${reason} · ${profile.model}`, model: profile.model, choices: reason, setup: null };
  }

  const { model } = result.setup;
  const option = models.find(item => item.providerId === providerId && item.value === model);
  const setup = profileChoices(settings, providerId, model, result.setup);
  const effort = setup.efforts.find(item => item.value === setup.reasoning);
  const mode = setup.modes.find(item => item.value === setup.permissionMode);
  const label = option ? profileModelLabel(option) : model;
  const effortLabel = effort?.ariaLabel ?? effort?.label;
  const choices = [effortLabel, mode?.label].filter(Boolean).join(' · ');
  return { icon, detail: [label, choices].filter(Boolean).join(' · '), model: label, effort: effortLabel, choices, setup };
}

export function profileChoices(
  settings: Readonly<ClaudianSettings>,
  providerId: string,
  model: string,
  resolved?: ProfileSetup,
) {
  const setup = resolved ?? profileSetupFromChat(providerId, getChatSettingsSnapshot(settings, providerId, model));
  const ui = ProviderRegistry.getChatUIConfig(providerId);
  return {
    ...setup,
    efforts: ui.getReasoningOptions(model, settings),
    modes: ui.getPermissionModeOptions?.(settings) ?? [],
  };
}
