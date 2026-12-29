import { formatComposerWikilink } from '@/features/chat/composer/composerWikilinks';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

/** Offers the open note in the empty composer shared by the main and side chats. */
export class ComposerNoteShortcut {
  constructor(
    private readonly input: ComposerInputElement,
    /** Composer region containing the input; an expanded popup control inside it keeps Tab for itself. */
    private readonly container: HTMLElement,
    private readonly deps: {
      readNotePath(): string | null;
      isSideChat(): boolean;
    },
  ) {}

  /** Recompute from the open note and destination, including changes made while the other draft was shown. */
  refresh(): void {
    const fallback = this.deps.isSideChat() ? 'chat.sideChat.placeholder' : 'chat.composer.placeholder';
    const hint = t(this.deps.readNotePath() === null ? fallback : 'chat.composer.placeholderWithNote');
    if (this.input.placeholder !== hint) this.input.placeholder = hint;
  }

  handleKeydown(event: KeyboardEvent): boolean {
    if (event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
      || event.isComposing || this.input.isComposing?.() || this.input.value !== ''
      || this.container.querySelector('[aria-expanded="true"]')) return false;
    const path = this.deps.readNotePath();
    if (path === null) return false;
    const reference = formatComposerWikilink(path);
    event.preventDefault();
    event.stopPropagation();
    if (this.input.replaceText) this.input.replaceText(0, 0, reference);
    else this.input.value = reference;
    const EventConstructor = this.input.ownerDocument.defaultView!.Event;
    this.input.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    return true;
  }
}
