import type { Command } from 'obsidian';

import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

export interface WorkbenchCommandDeps {
  readonly views: {
    getView(): ChatViewHost | null;
  };
}

export function createWorkbenchCommand(deps: WorkbenchCommandDeps): Command {
  return {
    id: 'toggle-workbench',
    name: t('chat.tabNavigation.commandToggleWorkbench'),
    checkCallback: (checking: boolean) => {
      const view = deps.views.getView();
      if (!view?.toggleWorkbench) return false;
      if (!checking) view.toggleWorkbench();
      return true;
    },
  };
}
