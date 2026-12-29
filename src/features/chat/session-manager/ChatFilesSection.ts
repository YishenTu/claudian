import { renderChatFileRows } from '@/features/chat/chat-context/chatFileRows';
import type { TabChatContextPort } from '@/features/chat/tabs/ChatTab';
import { t } from '@/i18n/i18n';

/** The shown chat's files in the session column: its artifacts, or the linked content of any other chat. */
export class ChatFilesSection {
  readonly #sectionEl: HTMLElement;
  readonly #headerEl: HTMLElement;
  readonly #rowsEl: HTMLElement;
  /** What the rows show, so an unrelated change keeps them with their focus and scroll position. */
  #shown: { readonly context: TabChatContextPort; readonly key: string } | null = null;

  constructor(parentEl: HTMLElement) {
    this.#sectionEl = parentEl.createDiv({ cls: 'claudian-chat-files-section', attr: { role: 'group' } });
    this.#headerEl = this.#sectionEl.createDiv({ cls: 'claudian-chat-files-header', attr: { 'aria-hidden': 'true' } });
    this.#rowsEl = this.#sectionEl.createDiv({ cls: 'claudian-chat-files-rows' });
    this.clear();
  }

  render(context: TabChatContextPort | null): void {
    if (!context) {
      this.clear();
      return;
    }
    const files = context.readFiles();
    const { editableLink } = context;
    if (files.files.length === 0 && editableLink !== null) {
      this.clear();
      return;
    }
    const title = t(files.kind === 'artifacts' ? 'chat.context.artifacts' : 'chat.context.title');
    const key = JSON.stringify([title, files, editableLink ?? null, editableLink === undefined]);
    if (this.#shown?.context === context && this.#shown.key === key) return;

    const isSameChat = this.#shown?.context === context;
    const { scrollTop, ownerDocument } = this.#rowsEl;
    const active = ownerDocument.activeElement;
    const focusedPath = active && this.#rowsEl.contains(active) ? active.getAttribute('data-path') : null;
    this.#shown = { context, key };
    this.#sectionEl.hidden = false;
    this.#sectionEl.setAttribute('aria-label', title);
    this.#headerEl.setText(title);
    this.#rowsEl.empty();
    const rows = renderChatFileRows(this.#rowsEl, files, {
      editableLink,
      onOpen: path => context.openFile(path),
      onLink: () => context.toggleLinkPicker(() => this.#rowsEl.querySelector<HTMLElement>('[aria-haspopup="dialog"]')),
    });
    if (!isSameChat) return;
    this.#rowsEl.scrollTop = scrollTop;
    if (focusedPath !== null) rows.find(row => row.dataset.path === focusedPath)?.focus({ preventScroll: true });
  }

  clear(): void {
    this.#shown = null;
    this.#sectionEl.hidden = true;
    this.#rowsEl.empty();
  }
}
