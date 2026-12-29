import { setIcon } from 'obsidian';

import { ChatProjectButton, type ChatProjectButtonDeps } from '@/features/chat/projects/ChatProjectButton';
import { t } from '@/i18n/i18n';

/** The files button in the context row or Zen welcome area. */
export interface ChatFilesControl {
  readonly icon: string;
  /** Omitted while there is only an offer to link something. */
  readonly label?: string;
  readonly name: string;
  readonly missing?: boolean;
  readonly opens?: 'menu' | 'dialog';
}

export interface ChatContextRowState {
  readonly title: string;
  readonly isQuick: boolean;
  readonly files: ChatFilesControl | null;
}

/**
 * A wide draft shows its choices above the editor. Narrow chats keep a header or footer throughout the chat.
 * Its elements persist across refreshes, so keyboard focus and open menus stay where they are.
 */
export class ChatContextRow {
  readonly project: ChatProjectButton;
  readonly filesEl: HTMLButtonElement;
  readonly #markEl: HTMLElement;
  readonly #titleEl: HTMLElement;
  readonly #filesIconEl: HTMLElement;
  readonly #filesLabelEl: HTMLElement;

  constructor(private readonly rowEl: HTMLElement, project: ChatProjectButtonDeps, onFiles: () => void) {
    rowEl.setAttribute('role', 'group');
    rowEl.setAttribute('aria-label', t('chat.context.label'));
    this.project = new ChatProjectButton(rowEl, project);
    rowEl.createSpan({ cls: 'claudian-chat-context-separator', text: '/', attr: { 'aria-hidden': 'true' } });
    this.#markEl = rowEl.createSpan({
      cls: 'claudian-quick-chat-mark', attr: { role: 'img', 'aria-label': t('chat.context.quickChat') },
    });
    setIcon(this.#markEl, 'feather');
    this.#titleEl = rowEl.createSpan({ cls: 'claudian-chat-context-title', attr: { role: 'heading', 'aria-level': '2' } });
    this.filesEl = rowEl.createEl('button', { cls: 'claudian-chat-files', attr: { type: 'button' } });
    this.#filesIconEl = this.filesEl.createSpan({ cls: 'claudian-chat-files-icon', attr: { 'aria-hidden': 'true' } });
    this.#filesLabelEl = this.filesEl.createSpan({ cls: 'claudian-chat-files-label' });
    this.filesEl.addEventListener('click', onFiles);
  }

  setPlacement(placement: 'header' | 'footer' | 'draft'): void {
    this.rowEl.toggleClass('claudian-chat-context--draft', placement === 'draft');
    this.rowEl.toggleClass('claudian-chat-context--header', placement === 'header');
    this.rowEl.toggleClass('claudian-chat-context--footer', placement === 'footer');
    this.#titleEl.hidden = placement !== 'header';
    // Zen can lend the files button to the greeting. Return it before positioning the feather.
    if (this.filesEl.parentElement !== this.rowEl) this.rowEl.appendChild(this.filesEl);
    if (placement === 'header') this.rowEl.insertBefore(this.#markEl, this.#titleEl);
    else this.rowEl.appendChild(this.#markEl);
    this.fit();
  }

  render({ title, isQuick, files }: ChatContextRowState): void {
    this.project.refresh();
    this.#markEl.hidden = !isQuick;
    this.#titleEl.setText(title);
    this.renderFiles(files);
    this.fit();
  }

  renderFiles(files: ChatFilesControl | null): void {
    this.filesEl.hidden = files === null;
    if (files) {
      this.#filesIconEl.empty();
      setIcon(this.#filesIconEl, files.icon);
      this.#filesLabelEl.setText(files.label ?? '');
      this.#filesLabelEl.hidden = files.label === undefined;
      this.filesEl.setAttribute('aria-label', files.name);
      this.filesEl.toggleClass('claudian-chat-files--missing', files.missing === true);
      if (files.opens) this.filesEl.setAttribute('aria-haspopup', files.opens);
      else {
        this.filesEl.removeAttribute('aria-haspopup');
        this.filesEl.removeAttribute('aria-expanded');
      }
    }
  }

  /**
   * Gives a header title that does not fit the room of the decorative folder icon, then of the files label. The
   * project's name and both controls always stay.
   */
  fit(): void {
    const drop = (part: 'icon' | 'label', dropped: boolean) => this.rowEl.toggleClass(`claudian-chat-context--no-${part}`, dropped);
    drop('icon', false);
    drop('label', false);
    if (this.#titleEl.hidden || !this.rowEl.offsetWidth) return;
    const overflows = (): boolean => this.#titleEl.scrollWidth > this.#titleEl.clientWidth
      || this.rowEl.scrollWidth > this.rowEl.clientWidth;
    if (!overflows()) return;
    drop('icon', true);
    if (!overflows() || this.filesEl.hidden) return;
    drop('label', true);
    drop('icon', false);
    if (overflows()) drop('icon', true);
  }
}
