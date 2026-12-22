import { setIcon } from 'obsidian';

import type { WidgetFrameHost } from '@/features/chat/rendering/widgets/WidgetFrameHost';
import { t } from '@/i18n/i18n';

function iconButton(parent: HTMLElement, label: string, icon: string, action: () => void) {
  const button = parent.createEl('button', { attr: { type: 'button', 'aria-label': label } });
  setIcon(button, icon);
  button.addEventListener('click', action);
  return button;
}

/** Host-owned controls. A frame may answer a read with text, never choose an action. */
export class WidgetActions {
  readonly toolbar: HTMLElement;
  readonly source: HTMLButtonElement;
  readonly #review: HTMLButtonElement;
  readonly #reset: HTMLButtonElement;
  readonly #panel: HTMLElement;
  #phase: 'closed' | 'reading' | 'reviewing' = 'closed';

  constructor(
    private readonly container: HTMLElement,
    private readonly host: WidgetFrameHost,
    private readonly title: string,
    actions: { source: () => void; reset: () => void; read: () => void },
  ) {
    const toolbar = this.toolbar = container.createDiv({ cls: 'claudian-widget-toolbar' });
    this.#review = iconButton(toolbar, t('chat.widget.review'), 'clipboard-list', () => {
      if (this.#phase !== 'closed') return this.closeReview();
      this.#phase = 'reading';
      this.#review.setAttribute('aria-expanded', 'true');
      actions.read();
    });
    this.#review.setAttribute('aria-expanded', 'false');
    this.#reset = iconButton(toolbar, t('chat.widget.reset'), 'rotate-ccw', actions.reset);
    this.source = iconButton(toolbar, t('chat.widget.showSource'), 'code-2', () => {
      actions.source();
      this.#review.disabled = this.#reset.disabled || this.source.getAttribute('aria-pressed') === 'true';
    });
    this.source.setAttribute('aria-pressed', 'false');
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
      });
    }
    this.#panel = container.createDiv({ cls: 'claudian-widget-review' });
    this.#panel.hidden = true;
  }

  setReady(ready: boolean): void {
    this.#reset.disabled = !ready;
    this.#review.disabled = !ready || this.source.getAttribute('aria-pressed') === 'true';
    if (!ready) this.closeReview();
  }

  closeReview(): void {
    if (this.#phase === 'closed') return;
    this.#phase = 'closed';
    this.#review.setAttribute('aria-expanded', 'false');
    this.#panel.hidden = true;
    this.#panel.empty();
  }

  showResult(text: string, png?: string): void {
    if (this.#phase !== 'reading') return;
    this.#phase = 'reviewing';
    const panel = this.#panel;
    panel.hidden = false;
    if (png) panel.createEl('img', { attr: { src: png, alt: '' } });
    if (text || !png) panel.createEl('pre', { text: text || t('chat.widget.empty') });
    if (!text && !png) return;

    const buttons = panel.createDiv();
    const status = panel.createDiv({ attr: { role: 'status' } });
    const button = (label: string, run: () => Promise<void>) => {
      const el = buttons.createEl('button', { text: label, attr: { type: 'button' } });
      el.addEventListener('click', () => {
        el.disabled = true;
        void run().catch(() => status.setText(t('chat.widget.failed'))).finally(() => { el.disabled = false; });
      });
    };
    if (text) button(t('chat.widget.copy'), async () => {
      await panel.ownerDocument.win.navigator.clipboard.writeText(text);
      status.setText(t('chat.codeBlock.copied'));
    });
    const insert = this.host.insertResult;
    if (text && insert) button(t('chat.widget.insert'), async () => {
      this.closeReview();
      if (this.container.hasAttribute('popover')) this.container.hidePopover();
      insert(text);
    });
    button(t('chat.widget.save'), async () => {
      const path = await this.host.saveResult(this.title, text, png);
      status.setText(t('chat.widget.saved', { path }));
    });
  }
}
