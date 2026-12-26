import { setIcon } from 'obsidian';

import type { ProviderPermissionModeOption } from '@/core/providers/types';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { t } from '@/i18n/i18n';
import { runToolbarAction, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

type PermissionCallbacks = Pick<ToolbarCallbacks, 'getSettings' | 'getUIConfig' | 'onPermissionModeChange'>;

/** Choice among the provider's permission modes. */
export class PermissionToggle {
  private readonly menu: ToolbarMenu;
  private readonly iconEl: HTMLElement;
  private readonly labelEl: HTMLElement;
  private callbacks: PermissionCallbacks;
  private visible = true;

  constructor(parentEl: HTMLElement, callbacks: PermissionCallbacks, menuGroup?: ToolbarMenuGroup) {
    this.callbacks = callbacks;
    this.menu = new ToolbarMenu(parentEl, {
      anchorCls: 'claudian-permission-toggle',
      menuLabel: t('chat.permissionMode.label'),
      closeOnSelect: true,
      group: menuGroup,
      onOpen: () => this.updateDisplay(),
    });
    this.iconEl = this.menu.createChipPart('claudian-toolbar-chip-icon');
    this.labelEl = this.menu.createChipPart('claudian-toolbar-chip-primary claudian-permission-label');
    this.updateDisplay();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.updateDisplay();
  }

  #getOptions(): readonly ProviderPermissionModeOption[] {
    return this.callbacks.getUIConfig().getPermissionModeOptions?.(this.callbacks.getSettings()) ?? [];
  }

  updateDisplay() {
    const options = this.#getOptions();
    const mode = this.callbacks.getSettings().permissionMode;
    // Settings arrive resolved against the provider's policy; never show a mode that would not run.
    const current = options.find(option => option.value === mode);
    if (!this.visible || !current) {
      this.menu.close(false);
      this.menu.anchorEl.addClass('claudian-hidden');
      return;
    }

    this.menu.anchorEl.removeClass('claudian-hidden');
    const bypasses = current.bypassesApprovals === true;
    this.labelEl.setText(current.label);
    this.iconEl.empty();
    this.iconEl.toggleClass('claudian-hidden', !bypasses);
    if (bypasses) setIcon(this.iconEl, 'shield-alert');
    this.menu.buttonEl.toggleClass('claudian-toolbar-chip--alert', bypasses);
    this.menu.buttonEl.setAttribute('aria-label', t('chat.permissionMode.current', { mode: current.label }));

    this.menu.menuEl.empty();
    for (const choice of options) {
      this.menu.createItem(this.menu.menuEl, {
        role: 'menuitemradio',
        checked: choice.value === mode,
        label: choice.label,
        detail: choice.description,
        showCheck: true,
        onSelect: () => {
          if (choice.value === this.callbacks.getSettings().permissionMode) return;
          runToolbarAction(async () => {
            await this.callbacks.onPermissionModeChange(choice.value);
            this.updateDisplay();
          }, t('chat.permissionMode.changeFailed'));
        },
      });
    }
    this.menu.restoreFocus();
  }
}
