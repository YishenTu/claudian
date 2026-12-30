import { type App, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';

export type ForkTarget = 'new-tab' | 'current-tab';

export function chooseForkTarget(app: App): Promise<ForkTarget | null> {
  return new Promise(resolve => {
    new ForkTargetModal(app, resolve).open();
  });
}

class ForkTargetModal extends AccessibleModal {
  private resolve: (target: ForkTarget | null) => void;
  private target: ForkTarget | null = null;

  constructor(app: App, resolve: (target: ForkTarget | null) => void) {
    super(app);
    this.resolve = resolve;
  }

  onOpen() {
    this.setTitle(t('chat.fork.chooseTarget'));
    this.modalEl.addClass('claudian-fork-target-modal');

    const list = this.contentEl.createDiv({ cls: 'claudian-fork-target-list' });

    this.createOption(list, 'current-tab', 'corner-down-right', t('chat.fork.targetCurrentTab'));
    this.createOption(list, 'new-tab', 'square-plus', t('chat.fork.targetNewTab'));
  }

  private createOption(container: HTMLElement, target: ForkTarget, icon: string, label: string): void {
    const item = container.createEl('button', {
      cls: 'claudian-fork-target-option',
      attr: { type: 'button' },
    });
    setIcon(item.createSpan({ cls: 'claudian-fork-target-option-icon' }), icon);
    item.createSpan({ text: label });
    item.addEventListener('click', () => {
      this.target = target;
      this.close();
    });
  }

  onClose() {
    this.resolve(this.target);
    this.contentEl.empty();
  }
}
