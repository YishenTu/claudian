import type { ProviderCapabilities, ProviderChatUIConfig, ProviderIconSvg } from '@/core/providers/types';

/** The model and reasoning a model picker displays; its owner decides where changes apply. */
export interface ModelPickerSettings extends Record<string, unknown> {
  model: string;
  reasoning: string | null;
}

export interface ProfileOption {
  id: string;
  name: string;
  providerId: string;
  detail: string;
  icon?: ProviderIconSvg | null;
  disabled: boolean;
}

export interface ProfilePicker {
  current: { id: string; name: string } | null;
  options(): ProfileOption[];
  select(id?: string): Promise<void>;
  add(): void;
  manage(): void;
}

export type ProfileRow = ProfilePicker | { current: { id: string; name: string } };

export interface ModelPickerCallbacks {
  getProfileRow?: () => ProfileRow | null;
  onModelChange: (model: string) => Promise<void>;
  onEffortLevelChange: (effort: string) => Promise<void>;
  onServiceTierChange?: (serviceTier: string) => Promise<void>;
  /** Last finite effort per model for the destination that owns this selection. */
  getEffortReturnPoints: () => Map<string, string>;
  getSettings: () => ModelPickerSettings;
  getEnvironmentVariables?: () => string;
  getUIConfig: () => ProviderChatUIConfig;
  getCapabilities: () => ProviderCapabilities;
}
