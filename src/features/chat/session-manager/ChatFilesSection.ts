import { renderChatFileRows } from '@/features/chat/chat-context/chatFileRows';
import { hasChatFiles } from '@/features/chat/chat-context/ChatFiles';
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
    const { editableLink } = context;
    if (!hasChatFiles(files) && editableLink !== null) {
      this.clear();
      return;
    }
    const title = t(files.kind === 'artifacts' ? 'chat.context.artifacts' : 'chat.context.title');
    const key = JSON.stringify([title, files, editableLink ?? null, editableLink === undefined]);
    if (this.#shown?.context === context && this.#shown.key === key) return;

    const isSameChat = this.#shown?.context === context;
    const { scrollTop, ownerDocument } = this.#rowsEl;
    const active = ownerDocument.activeElement;
    const wasFocused = this.#sectionEl.contains(active);
    const focusedPath = active?.getAttribute('data-path') ?? undefined;
    this.#shown = { context, key };
    this.#sectionEl.hidden = false;
    this.#sectionEl.setAttribute('aria-label', title);
    const expanded = isSameChat && !!this.#rowsEl.querySelector('.claudian-chat-file--other[aria-expanded="true"]');
    this.#rowsEl.empty();
    const rows = renderChatFileRows(this.#rowsEl, files, {
      editableLink, headerEl: this.#headerEl, expanded,
      onOpen: path => context.openFile(path),
      onLink: () => context.toggleLinkPicker(() => this.#rowsEl.querySelector<HTMLElement>('[aria-haspopup="dialog"]')),
    });
    if (!isSameChat) return;
    this.#rowsEl.scrollTop = scrollTop;
    if (wasFocused) {
      const row = editableLink !== undefined ? rows[0] : rows.find(item => item.dataset.path === focusedPath);
      // A task edit can move the focused file behind the collapsed disclosure.
      const target = row?.hidden ? rows.find(item => item.hasAttribute('aria-expanded')) : row;
      (target ?? rows[0])?.focus({ preventScroll: true });
    }
  }

  clear(): void {
    this.#shown = null;
    this.#sectionEl.hidden = true;
    this.#headerEl.empty();
    this.#rowsEl.empty();
  }
}
