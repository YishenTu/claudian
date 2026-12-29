import type { ChatSettings } from '@/core/providers/ChatSettings';
import type { ProviderId } from '@/core/providers/types';
import type { AccountUsageHost } from '@/features/chat/account-usage/AccountUsagePanel';
import type { ModelPickerCallbacks } from '@/shared/toolbar/types';

export type ToolbarSettings = ChatSettings & Record<string, unknown>;

export interface ToolbarCallbacks extends ModelPickerCallbacks {
  accountUsageHost: AccountUsageHost;
  /** The provider this chat runs on, or would start on. */
  getProviderId: () => ProviderId | null;
  onServiceTierChange: (serviceTier: string) => Promise<void>;
  onPermissionModeChange: (mode: string) => Promise<void>;
  getSettings: () => ToolbarSettings;
}
