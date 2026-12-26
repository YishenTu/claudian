import { setIcon } from 'obsidian';

import { bindCopyFeedback } from '@/features/chat/rendering/markdown/CopyableCodeFence';
import { t } from '@/i18n/i18n';

function iconButton(parent: HTMLElement, label: string, icon: string, action?: () => void) {
  const button = parent.createEl('button', { attr: { type: 'button', 'aria-label': label } });
  setIcon(button, icon);
  if (action) button.addEventListener('click', action);
  return button;
}

export class WidgetActions {
  readonly toolbar: HTMLElement;
  readonly chat?: { source: HTMLButtonElement; copy: HTMLButtonElement };
  readonly #reset: HTMLButtonElement;

  constructor(container: HTMLElement, actions: {
    chat?: { markdown: () => string; source: () => void };
    reset: () => void;
    expanded: (open: boolean) => void;
  }) {
    const toolbar = this.toolbar = container.createDiv({ cls: 'claudian-widget-toolbar' });
    this.#reset = iconButton(toolbar, t('chat.widget.reset'), 'rotate-ccw', actions.reset);
    if (actions.chat) {
      const source = iconButton(toolbar, t('chat.widget.showSource'), 'code-2', actions.chat.source);
      source.setAttribute('aria-pressed', 'false');
      const label = t('chat.widget.copyForNote');
      const copy = iconButton(toolbar, label, 'clipboard-copy');
      const feedback = (copied: boolean) => {
        copy.setAttribute('aria-label', copied ? t('chat.codeBlock.copied') : label);
        setIcon(copy, copied ? 'check' : 'clipboard-copy');
      };
      bindCopyFeedback(copy, actions.chat.markdown, () => feedback(true), () => feedback(false));
      this.chat = { source, copy };
    }
    // The top layer enlarges the existing frame without reparenting it or running its scripts again.
    if (typeof container.showPopover === 'function') {
      // Outside the view scope Obsidian can suppress native dismissal but still deliver the key.
      container.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing || !container.matches(':popover-open')) return;
        event.preventDefault();
        event.stopPropagation();
        container.hidePopover();
      });
      const expand = iconButton(toolbar, t('chat.widget.expand'), 'maximize-2', () => {
        if (container.matches(':popover-open')) {
          container.hidePopover();
        } else {
          container.popover = 'auto';
          container.showPopover();
        }
      });
      container.addEventListener('toggle', () => {
        const open = container.matches(':popover-open');
        if (!open) container.removeAttribute('popover');
        const label = open ? t('chat.widget.collapse') : t('chat.widget.expand');
        expand.setAttribute('aria-label', label);
        setIcon(expand, open ? 'minimize-2' : 'maximize-2');
        actions.expanded(open);
      });
    }
  }

  setReady(ready: boolean): void {
    this.#reset.disabled = !ready;
  }
}
