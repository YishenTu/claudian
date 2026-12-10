import type { ProviderCapabilities, ProviderChatUIConfig, ProviderId } from '@/core/providers/types';

export interface ModelPickerRoleBadge {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly iconClassName?: string;
}

export interface ModelPickerRoleOption extends ModelPickerRoleBadge {
  readonly providerId?: ProviderId;
  readonly detail?: string;
  readonly selected: boolean;
}

/** The model and reasoning a model picker displays; its owner decides where changes apply. */
export interface ModelPickerSettings extends Record<string, unknown> {
  model: string;
  reasoning: string | null;
  providerId?: ProviderId;
}

export interface ModelPickerCallbacks {
  onModelChange: (model: string) => Promise<void>;
  onProviderModelChange?: (providerId: ProviderId, model: string) => Promise<void>;
  onEffortLevelChange: (effort: string) => Promise<void>;
  onOpenUnifiedPicker?: () => void;
  getActiveRoleBadge?: () => ModelPickerRoleBadge | null;
  getRoleOptions?: () => readonly ModelPickerRoleOption[];
  onSelectRole?: (roleId: string | null) => Promise<void>;
  getSettings: () => ModelPickerSettings;
  getEnvironmentVariables?: () => string;
  getUIConfig: () => ProviderChatUIConfig;
  getCapabilities: () => ProviderCapabilities;
}
