import type { Command } from 'obsidian';

import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

export interface UnifiedPickerCommandDeps {
  readonly views: {
    getView(): ChatViewHost | null;
  };
}

export function createUnifiedPickerCommand(deps: UnifiedPickerCommandDeps): Command {
  return {
    id: 'open-unified-picker',
    name: t('chat.tabNavigation.commandUnifiedPicker'),
    checkCallback: (checking: boolean) => {
      const view = deps.views.getView();
      if (!view?.getActiveTab() || !view.openUnifiedPicker) return false;
      if (!checking) view.openUnifiedPicker();
      return true;
    },
  };
}
