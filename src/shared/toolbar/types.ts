import type { ProviderCapabilities, ProviderChatUIConfig } from '@/core/providers/types';

/** The model and reasoning a model picker displays; its owner decides where changes apply. */
export interface ModelPickerSettings extends Record<string, unknown> {
  model: string;
  reasoning: string | null;
}

export interface ModelPickerCallbacks {
  onModelChange: (model: string) => Promise<void>;
  /** Reset can restore both controls in one settings update. */
  onEffortLevelChange: (effort: string, serviceTier?: string) => Promise<void>;
  onServiceTierChange?: (serviceTier: string) => Promise<void>;
  /** Last finite effort per model for the destination that owns this selection. */
  getEffortReturnPoints: () => Map<string, string>;
  getSettings: () => ModelPickerSettings;
  getEnvironmentVariables?: () => string;
  getUIConfig: () => ProviderChatUIConfig;
  getCapabilities: () => ProviderCapabilities;
}
