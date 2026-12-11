import type { ProviderChatUIConfig } from '../../../core/providers/types';
import { ROVO_PROVIDER_ICON } from '../../../shared/icons';
import { getRovoPermissionModeOptions } from '../permissionModes';
import { rovoModelPolicy } from '../RovoModelPolicy';

export const rovoChatUIConfig: ProviderChatUIConfig = {
  ...rovoModelPolicy,
  getPermissionModeOptions: getRovoPermissionModeOptions,
  getProviderIcon() {
    return ROVO_PROVIDER_ICON;
  },
};
