import { type App, Notice } from 'obsidian';

import { t } from '@/i18n/i18n';
import { AccessibleModal, setModalAccessibility } from '@/shared/modals/AccessibleModal';

/** A dialog that looks like the thing it edits, so its title is only announced. */
export abstract class EditorModal extends AccessibleModal {
  protected constructor(app: App, title: string, cls: string) {
    super(app);
    setModalAccessibility(this.modalEl, title);
    for (const name of ['claudian-editor-modal', 'claudian-fields', cls]) this.modalEl.addClass(name);
  }

  /** The bottom row, with room for a note before its buttons. */
  protected addFooter(save: () => void): { note: HTMLElement; saveButton: HTMLButtonElement } {
    const footer = this.contentEl.createDiv({ cls: 'claudian-editor-footer' });
    const note = footer.createDiv({ cls: 'claudian-editor-note' });
    const cancel = footer.createEl('button', { cls: 'claudian-editor-button', text: t('common.cancel'), attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    const saveButton = footer.createEl('button', {
      cls: 'claudian-editor-button claudian-editor-button--primary', text: t('common.save'), attr: { type: 'button' },
    });
    saveButton.addEventListener('click', save);
    return { note, saveButton };
  }
}

/** Shows what is wrong with a field right after it, until the field is edited. */
export class FieldError {
  readonly #el: HTMLElement;

  constructor(private readonly field: HTMLInputElement | HTMLTextAreaElement, parent: HTMLElement) {
    this.#el = parent.createDiv({ cls: 'claudian-editor-error' });
    field.addEventListener('input', () => {
      this.#el.empty();
      this.#el.removeAttribute('role');
      field.removeAttribute('aria-invalid');
    });
  }

  /** Falls back to a notice when the editor was closed before its save failed. */
  show(message: string): void {
    if (!this.field.isConnected) {
      new Notice(message);
      return;
    }
    this.field.setAttribute('aria-invalid', 'true');
    this.#el.setAttribute('role', 'alert');
    this.#el.setText(message);
    this.field.focus();
  }
}
