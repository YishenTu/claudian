import { t } from '@/i18n/i18n';
import { nextToolbarId, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

/** The project a later session joins, chosen from the same kind of menu as in the composer's toolbar. */
export class ProjectPicker {
  private readonly menu: ToolbarMenu;
  private readonly nameEl: HTMLElement;

  constructor(
    el: HTMLElement,
    labelEl: HTMLElement,
    private readonly projects: readonly { readonly id: string; readonly name: string }[],
    menus: ToolbarMenuGroup,
    private projectId: string | undefined,
  ) {
    this.menu = new ToolbarMenu(el, {
      anchorCls: 'claudian-letter-project',
      menuLabel: t('chat.scheduled.project'),
      closeOnSelect: true,
      group: menus,
      onOpen: () => this.present(),
    });
    this.nameEl = this.menu.createChipPart('claudian-toolbar-chip-primary');
    this.nameEl.id = nextToolbarId('project');
    this.menu.buttonEl.setAttribute('aria-labelledby', `${labelEl.id} ${this.nameEl.id}`);
    this.present();
  }

  get value(): string | undefined {
    return this.projectId;
  }

  private present(): void {
    const choices = [{ id: undefined, name: t('common.none') }, ...this.projects];
    const current = choices.find(({ id }) => id === this.projectId);
    // A project that is gone is named as such until the user picks another choice.
    this.nameEl.setText(current?.name ?? t('chat.scheduled.unavailable'));
    this.menu.menuEl.empty();
    for (const choice of choices) {
      this.menu.createItem(this.menu.menuEl, {
        role: 'menuitemradio',
        checked: choice === current,
        label: choice.name,
        key: choice.id,
        showCheck: true,
        onSelect: () => {
          this.projectId = choice.id;
          this.present();
        },
      });
    }
  }
}
