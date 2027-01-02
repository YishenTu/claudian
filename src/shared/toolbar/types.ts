import type { ProviderCapabilities, ProviderChatUIConfig, ProviderIconSvg } from '@/core/providers/types';

/** The model and reasoning a model picker displays; its owner decides where changes apply. */
export interface ModelPickerSettings extends Record<string, unknown> {
  model: string;
  /** There is a saved selection, but no provider to display it. */
  modelUnavailable?: boolean;
  reasoning: string | null;
}

export interface ProfileOption {
  id: string;
  name: string;
  providerId: string;
  detail: string;
  icon?: ProviderIconSvg | null;
  selected: boolean;
  select?: () => Promise<void>;
}

export interface ProfileRow {
  name?: string;
  scope: 'chat' | 'schedule';
  manage(): void;
  panel(settings: ModelPickerSettings): {
    locked: boolean;
    options: ProfileOption[];
    reset?: { label: string; run(): Promise<void> };
    hint?: string;
  };
}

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
