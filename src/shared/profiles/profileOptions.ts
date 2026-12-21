import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import { findProviderModelOption } from '@/core/providers/conversationModel';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderUIOption } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import type { ProfileSetup } from '@/core/types/Profile';
import { t } from '@/i18n/i18n';
import { getProviderPickerModelOptions } from '@/shared/toolbar/providerPickerModelOptions';

export function profileModels(settings: Readonly<ClaudianSettings>) {
  return getProviderPickerModelOptions(() => settings).filter(model => model.isAvailable !== false);
}

export function resolveProfile(
  settings: Readonly<ClaudianSettings>,
  profile: ProfileSetup,
  models: readonly ProviderUIOption[],
) {
  const { providerId } = profile;
  const registered = ProviderRegistry.getRegisteredProviderIds().includes(providerId);
  const icon = registered ? ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.() : null;
  const enabled = registered && ProviderRegistry.isEnabled(providerId, settings);
  const match = (value: string | null) => models.find(item => item.providerId === providerId && item.value === value);
  const option = enabled && (match(profile.model) ?? match(findProviderModelOption(providerId, profile.model, settings)));
  if (!option) {
    const reason = enabled ? t('chat.modelPicker.unavailable') : t('settings.profiles.disabled');
    return { icon, detail: `${reason} · ${profile.model}`, setup: null };
  }

  const setup = profileChoices(settings, providerId, option.value, profile);
  const effort = setup.efforts.find(item => item.value === setup.reasoning);
  const mode = setup.modes.find(item => item.value === setup.permissionMode);
  const detail = [option.label, effort?.ariaLabel ?? effort?.label, mode?.label].filter(Boolean).join(' · ');
  return { icon, detail, setup };
}

export function profileChoices(
  settings: Readonly<ClaudianSettings>,
  providerId: string,
  model: string,
  initial?: ProfileSetup,
) {
  const snapshot = getChatSettingsSnapshot(settings, providerId, model, {
    selectedReasoning: initial?.reasoning ?? undefined,
    selectedPermissionMode: initial?.permissionMode,
  });
  const ui = ProviderRegistry.getChatUIConfig(providerId);
  return {
    providerId, model, reasoning: snapshot.reasoning, permissionMode: snapshot.permissionMode,
    efforts: ui.getReasoningOptions(model, snapshot),
    modes: ui.getPermissionModeOptions?.(snapshot) ?? [],
  };
}
