import { setIcon } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { nextToolbarId, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

import { LETTER_PICKER } from './letterEditor';

interface Placement {
  projectId?: string;
  taskFolderPath?: string;
}

/** Folders are optional and scoped to a project, including the no-project choice. */
export function renderProjectPicker(
  address: HTMLElement, host: ChatFeatureHost, menus: ToolbarMenuGroup,
  current: () => Placement, choose: (placement: Placement) => void,
  folders?: ReadonlyMap<string | undefined, ReadonlySet<string>>,
): HTMLElement | undefined {
  const projects = host.projects.list().filter(project => !project.isArchived);
  const choices: { name: string; placement: Placement }[] = [];
  for (const { id, name } of [{ id: undefined, name: t('chat.inbox.none') }, ...projects]) {
    choices.push({ name, placement: { projectId: id } });
    for (const path of folders?.get(id) ?? []) {
      choices.push({ name: `${name} / ${path}`, placement: { projectId: id, taskFolderPath: path } });
    }
  }
  // A missing saved destination remains visible until the user replaces it.
  const saved = current();
  if (choices.length === 1 && !saved.projectId && !saved.taskFolderPath) return;
  const el = address.createDiv({ cls: LETTER_PICKER });
  const label = el.createSpan({ cls: 'claudian-hidden', text: t('chat.inbox.place'), attr: { id: nextToolbarId('place') } });
  const menu = new ToolbarMenu(el, {
    anchorCls: 'claudian-letter-project',
    menuLabel: t('chat.scheduled.project'),
    closeOnSelect: true,
    group: menus,
    onOpen: present,
  });
  setIcon(menu.createChipPart('claudian-mail-project-icon'), 'folder');
  const nameEl = menu.createChipPart('claudian-toolbar-chip-primary');
  nameEl.id = nextToolbarId('project');
  menu.buttonEl.setAttribute('aria-labelledby', `${label.id} ${nameEl.id}`);
  present();
  return el;

  function present() {
    const { projectId, taskFolderPath } = current();
    const selected = choices.find(({ placement }) => placement.projectId === projectId && placement.taskFolderPath === taskFolderPath);
    nameEl.setText(selected?.name ?? t('chat.scheduled.unavailable'));
    menu.menuEl.empty();
    choices.forEach((choice, index) => {
      menu.createItem(menu.menuEl, {
        role: 'menuitemradio', checked: choice === selected, label: choice.name, key: String(index), showCheck: true,
        onSelect: () => {
          choose(choice.placement);
          present();
        },
      });
    });
  }
}
