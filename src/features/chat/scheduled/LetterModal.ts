import { type App, Scope } from 'obsidian';

import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

/** Obsidian handles Escape before the DOM menu can, so back out of a search or menu before closing the letter. */
export abstract class LetterModal extends AccessibleModal {
  protected readonly menus = new ToolbarMenuGroup();
  private readonly menuScope = new Scope(this.scope);

  constructor(app: App) {
    super(app);
    this.menuScope.register([], 'Escape', () => {
      if (!this.backOut()) this.close();
      return false;
    });
  }

  /** Leaves whatever is open over the letter; false when nothing is. */
  protected backOut(): boolean {
    return this.menus.closeOpenMenu('escape');
  }

  override onOpen(): void {
    this.app.keymap.pushScope(this.menuScope);
  }

  override onClose(): void {
    this.menus.destroy();
    this.app.keymap.popScope(this.menuScope);
  }
}
