import type { ChatSettings } from '@/core/providers/ChatSettings';
import type { ModelPickerCallbacks } from '@/shared/toolbar/types';

export type ToolbarSettings = ChatSettings & Record<string, unknown>;

export interface ToolbarCallbacks extends ModelPickerCallbacks {
  onServiceTierChange: (serviceTier: string) => Promise<void>;
  onPermissionModeChange: (mode: string) => Promise<void>;
  getSettings: () => ToolbarSettings;
}
