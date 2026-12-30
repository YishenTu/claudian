import { renderChatFileRows } from '@/features/chat/chat-context/chatFileRows';
import { hasChatFileControls } from '@/features/chat/chat-context/ChatFiles';
import type { TabChatContextPort } from '@/features/chat/tabs/ChatTab';
import { t } from '@/i18n/i18n';

/** The shown chat's files in the session column: its artifacts, or the linked content of any other chat. */
export class ChatFilesSection {
  readonly #sectionEl: HTMLElement;
  readonly #headerEl: HTMLElement;
  readonly #rowsEl: HTMLElement;
  /** What the rows show, so an unrelated change keeps them with their focus and scroll position. */
  #shown: {
    readonly context: TabChatContextPort;
    readonly folderPath: string | null;
    readonly key: string;
  } | null = null;

  constructor(parentEl: HTMLElement) {
    this.#sectionEl = parentEl.createDiv({ cls: 'claudian-chat-files-section', attr: { role: 'group' } });
    this.#headerEl = this.#sectionEl.createDiv({ cls: 'claudian-chat-files-header' });
    this.#rowsEl = this.#sectionEl.createDiv({ cls: 'claudian-chat-files-rows' });
    this.clear();
  }

  /** A status change can switch the active tab without changing the files of the one already shown. */
  follow(context: TabChatContextPort | null): void {
    if (this.#shown?.context !== context) this.render(context);
  }

  render(context: TabChatContextPort | null): void {
    if (!context) {
      this.clear();
      return;
    }
    const files = context.readFiles();
    if (!hasChatFileControls(files)) {
      this.clear();
      return;
    }
    const title = t(files.kind === 'artifacts' ? 'chat.context.artifacts' : 'chat.context.title');
    const key = JSON.stringify([title, files]);
    if (this.#shown?.context === context && this.#shown.key === key) return;

    const isSameChat = this.#shown?.context === context;
    const folderPath = files.kind === 'artifacts' ? files.folderPath : null;
    const isSameList = isSameChat && this.#shown?.folderPath === folderPath;
    const { scrollTop, ownerDocument } = this.#rowsEl;
    const active = ownerDocument.activeElement;
    const wasFocused = this.#sectionEl.contains(active);
    const focusedPath = isSameList ? active?.getAttribute('data-path') : null;
    this.#shown = { context, folderPath, key };
    this.#sectionEl.hidden = false;
    this.#sectionEl.setAttribute('aria-label', title);
    this.#rowsEl.empty();
    const rows = renderChatFileRows(this.#rowsEl, files, {
      headerEl: this.#headerEl,
      onOpen: path => context.openFile(path),
      onLink: () => context.toggleLinkPicker(() => this.#rowsEl.querySelector<HTMLElement>('[aria-haspopup="dialog"]')),
    });
    this.#rowsEl.scrollTop = isSameList ? scrollTop : 0;
    if (isSameChat && wasFocused) {
      const row = rows.find(item => item.dataset.path === focusedPath) ?? rows[0];
      // Native focus reveals a row that moved outside the list viewport.
      row?.focus();
    }
  }

  focusFirst(): void {
    this.#sectionEl.querySelector('button')?.focus();
  }

  clear(): void {
    this.#shown = null;
    this.#sectionEl.hidden = true;
    this.#headerEl.empty();
    this.#rowsEl.empty();
  }
}
