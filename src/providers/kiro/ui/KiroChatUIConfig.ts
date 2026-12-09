import type {
  ProviderChatUIConfig,
  ProviderIconSvg,
  ProviderPermissionModeOption,
} from '../../../core/providers/types';
import { KIRO_PROVIDER_ICON } from '../../../shared/icons';
import { kiroModelPolicy } from '../KiroModelPolicy';
import { getKiroPermissionModeOptions } from '../permissionModes';

/**
 * Chat UI configuration for Kiro provider.
 */
export const kiroChatUIConfig: ProviderChatUIConfig = {
  ...kiroModelPolicy,

  getProviderIcon(): ProviderIconSvg {
    return KIRO_PROVIDER_ICON;
  },

  getPermissionModeOptions(): readonly ProviderPermissionModeOption[] {
    return getKiroPermissionModeOptions();
  },

  prepareAssistantMarkdown(markdown: string): string {
    // No special transformation needed for Kiro responses
    return markdown;
  },
};
