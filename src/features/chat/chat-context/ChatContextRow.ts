import { setIcon } from 'obsidian';

import { ChatProjectButton, type ChatProjectButtonDeps } from '@/features/chat/projects/ChatProjectButton';
import { t } from '@/i18n/i18n';

/** The files button in the context row. */
export interface ChatFilesControl {
  readonly kind: 'artifacts' | 'sidebar-artifacts' | 'link-picker' | 'linked-file';
  readonly icon: string;
  /** Omitted while there is only an offer to link something. */
  readonly label?: string;
  readonly name: string;
  readonly missing?: boolean;
}

export interface ChatContextRowState {
  readonly taskFolderPath?: string;
  readonly isQuick: boolean;
  readonly files: ChatFilesControl | null;
}

/**
 * A wide draft shows its choices above the editor. Narrow chats keep this row below the editor.
 * Its elements persist across refreshes, so keyboard focus and open menus stay where they are.
 */
export class ChatContextRow {
  readonly #project: ChatProjectButton;
  readonly filesEl: HTMLButtonElement;
  readonly #markEl: HTMLElement;
  readonly #folderEl: HTMLElement;
  readonly #folderLabelEl: HTMLElement;
  readonly #filesIconEl: HTMLElement;
  readonly #filesLabelEl: HTMLElement;

  constructor(private readonly rowEl: HTMLElement, project: ChatProjectButtonDeps, onFiles: () => void) {
    rowEl.setAttribute('role', 'group');
    rowEl.setAttribute('aria-label', t('chat.context.label'));
    this.#project = new ChatProjectButton(rowEl, project);
    this.#folderEl = rowEl.createSpan({ cls: 'claudian-task-folder' });
    setIcon(this.#folderEl.createSpan({ cls: 'claudian-chat-files-icon', attr: { 'aria-hidden': 'true' } }), 'list-checks');
    this.#folderLabelEl = this.#folderEl.createSpan({ cls: 'claudian-chat-files-label' });
    this.filesEl = rowEl.createEl('button', { cls: 'claudian-chat-files', attr: { type: 'button' } });
    this.#filesIconEl = this.filesEl.createSpan({ cls: 'claudian-chat-files-icon', attr: { 'aria-hidden': 'true' } });
    this.#filesLabelEl = this.filesEl.createSpan({ cls: 'claudian-chat-files-label' });
    this.filesEl.addEventListener('click', onFiles);
    this.#markEl = rowEl.createSpan({
      cls: 'claudian-quick-chat-mark', attr: { role: 'img', 'aria-label': t('chat.context.quickChat') },
    });
    setIcon(this.#markEl, 'feather');
  }

  setPlacement(placement: 'footer' | 'draft'): void {
    this.rowEl.toggleClass('claudian-chat-context--draft', placement === 'draft');
    this.rowEl.toggleClass('claudian-chat-context--footer', placement === 'footer');
  }

  render({ taskFolderPath, isQuick, files }: ChatContextRowState): void {
    this.#project.refresh();
    this.#markEl.hidden = !isQuick;
    this.#folderEl.hidden = !taskFolderPath;
    this.#folderEl.title = taskFolderPath ?? '';
    this.#folderLabelEl.setText(taskFolderPath?.split('/').pop() ?? '');
    this.#renderFiles(files);
  }

  #renderFiles(files: ChatFilesControl | null): void {
    this.rowEl.toggleClass('claudian-chat-context--artifacts', files?.kind === 'artifacts');
    this.filesEl.hidden = files === null;
    if (!files) return;
    this.#filesIconEl.empty();
    setIcon(this.#filesIconEl, files.icon);
    const { label } = files;
    this.#filesLabelEl.setText(label ?? '');
    this.#filesLabelEl.hidden = label === undefined;
    this.filesEl.setAttribute('aria-label', files.name);
    this.filesEl.toggleClass('claudian-chat-files--missing', files.missing === true);
    if (files.kind === 'artifacts' || files.kind === 'link-picker') {
      this.filesEl.setAttribute('aria-haspopup', files.kind === 'artifacts' ? 'menu' : 'dialog');
    } else {
      this.filesEl.removeAttribute('aria-haspopup');
      this.filesEl.removeAttribute('aria-expanded');
    }
  }
}
