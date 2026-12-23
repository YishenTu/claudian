import { detectSideChatCommand } from '@/core/commands/builtInCommands';
import type { ChatMessage } from '@/core/types';
import type { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { appendRawDraftSuffix } from '@/features/chat/utils/draftText';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export type ComposerDestination = 'main' | 'side';
export interface ComposerDraft {
  readonly content: string;
  readonly images: NonNullable<ChatMessage['images']>;
  /** Main only: the text edits an earlier prompt. It stays an edit however it changes, until it is sent or dropped. */
  readonly editsPrompt?: true;
  /**
   * Main only: the draft set aside when a side command or an edit took the composer. It returns once the composer is
   * sent or emptied, or the edit is dropped, even if the command was meanwhile edited into ordinary text.
   */
  readonly displaced?: ComposerDraft;
}
export type UnsentDraft = Pick<ChatMessage, 'content' | 'images'> & Pick<ComposerDraft, 'editsPrompt' | 'displaced'>;

const BLANK: ComposerDraft = { content: '', images: [] };

function isBlank(draft: ComposerDraft): boolean {
  return !draft.editsPrompt && !draft.content.trim() && draft.images.length === 0;
}

/** In main, an edit or a side command keeps the composer to itself, and an edit wins over a command. 0 shares it. */
function precedence(destination: ComposerDestination, draft: UnsentDraft): number {
  if (destination === 'side') return 0;
  if (draft.editsPrompt) return 2;
  return detectSideChatCommand(draft.content) ? 1 : 0;
}

/**
 * Puts `draft` ahead of what is already there, unless one of them keeps the composer to itself: the other is then
 * set aside, whichever arrives first, so neither a side chat nor an edited prompt receives it. Between two commands,
 * the one already shown stays.
 */
export function mergeDrafts(destination: ComposerDestination, draft: UnsentDraft, existing: ComposerDraft): ComposerDraft {
  const { displaced = BLANK, ...rest } = draft;
  const incoming = { ...rest, images: rest.images ?? [] };
  const { displaced: existingDisplaced = BLANK, ...shown } = existing;
  const incomingPrecedence = precedence(destination, incoming);
  const shownPrecedence = precedence(destination, shown);
  let next: ComposerDraft;
  let aside: ComposerDraft;
  if (incomingPrecedence > shownPrecedence) {
    next = incoming;
    aside = mergeDrafts(destination, displaced, existing);
  } else if (shownPrecedence > 0) {
    next = shown;
    aside = mergeDrafts(destination, draft, existingDisplaced);
  } else {
    next = { ...shown, content: appendRawDraftSuffix(incoming.content, shown.content), images: [...incoming.images, ...shown.images] };
    aside = isBlank(displaced) ? existingDisplaced : mergeDrafts(destination, displaced, existingDisplaced);
  }
  return isBlank(aside) ? next : { ...next, displaced: aside };
}

/** The attached composer: it shows the draft of the destination it derives from its own presentation. */
export interface ComposerDraftView {
  getInput(): ComposerInputElement;
  getImages(): ImageContextManager | null;
  getDestination(): ComposerDestination;
  /** The shown draft was replaced by something other than the user's typing. */
  onShown(): void;
}

/**
 * Owns a session's unsent drafts, in memory, for as long as the session lives. While a composer is attached it
 * holds the text and images of the draft it shows; detaching saves them here, so no other owner needs a copy.
 */
export class ComposerDraftController {
  readonly #drafts: Record<ComposerDestination, ComposerDraft> = { main: BLANK, side: BLANK };
  #view: ComposerDraftView | null = null;

  get destination(): ComposerDestination { return this.#view?.getDestination() ?? 'main'; }

  get isEmpty(): boolean { return isBlank(this.capture('main')) && isBlank(this.capture('side')); }

  attach(view: ComposerDraftView): void {
    if (this.#view) throw new Error('Composer drafts already attached');
    this.#view = view;
    this.#show();
  }

  /** Call while the composer still holds its text. */
  detach(): void {
    this.#save();
    this.#view = null;
  }

  capture(destination: ComposerDestination = this.destination): ComposerDraft {
    const stored = this.#drafts[destination];
    if (!this.#view || destination !== this.destination) return { ...stored, images: [...stored.images] };
    return { ...stored, content: this.#view.getInput().value, images: [...this.#view.getImages()?.getAttachedImages() ?? []] };
  }

  /** Takes the shown draft to send it. An edit stays marked, for a caller that has to return it. */
  consume(destination: ComposerDestination = this.destination): ComposerDraft {
    const { displaced: _returns, ...draft } = this.capture(destination);
    this.restore(destination, BLANK);
    return draft;
  }

  /** Once the user has emptied the composer, the draft set aside comes back. */
  handleUserEdit(): void {
    if (this.destination === 'main' && this.#drafts.main.displaced && isBlank(this.capture())) this.restore('main', BLANK);
  }

  restore(destination: ComposerDestination, draft: UnsentDraft,
    options: { merge?: boolean; focus?: boolean; notify?: boolean } = {}): void {
    let next = mergeDrafts(destination, draft, options.merge ? this.capture(destination) : BLANK);
    // Replacing what is visible, as a rewind does, must not discard what is out of sight.
    const displaced = next.displaced ?? this.#drafts[destination].displaced;
    if (displaced) next = isBlank(next) ? displaced : { ...next, displaced };
    this.#replace(destination, next, options);
  }

  /** Drops an edited prompt that was not sent; the draft set aside for it comes back. */
  dropEdit(): void {
    if (this.#drafts.main.editsPrompt) this.restore('main', BLANK);
  }

  /** Moves the whole main draft here from another session. The returned function puts both back as they were. */
  takeMainFrom(source: ComposerDraftController): () => void {
    const moved = source.capture('main');
    const own = this.capture('main');
    source.#replace('main', BLANK);
    this.#replace('main', mergeDrafts('main', own, moved));
    return () => {
      this.#replace('main', own);
      source.#replace('main', moved);
    };
  }

  /** The caller changes panel presentation synchronously; no second destination state is stored here. */
  changeDestination(updatePresentation: () => void): void {
    this.#save();
    updatePresentation();
    this.#show();
  }

  #replace(destination: ComposerDestination, draft: ComposerDraft, options: { focus?: boolean; notify?: boolean } = {}): void {
    const shown = this.capture(destination);
    this.#drafts[destination] = draft;
    if (destination !== this.destination) return;
    // A change behind the composer leaves its caret, undo history and pending pastes alone.
    if (draft.content === shown.content && draft.images.length === shown.images.length
      && draft.images.every((image, index) => image === shown.images[index])) {
      if (options.focus) this.#view?.getInput().focus();
      return;
    }
    this.#show(options);
  }

  #save(): void {
    this.#drafts[this.destination] = this.capture();
  }

  #show({ focus = false, notify = false }: { focus?: boolean; notify?: boolean } = {}): void {
    if (!this.#view) return;
    const draft = this.#drafts[this.destination];
    const input = this.#view.getInput();
    const images = this.#view.getImages();
    input.value = draft.content;
    if (draft.images.length) images?.setImages([...draft.images]);
    else images?.clearImages();
    this.#view.onShown();
    if (focus) input.focus();
    if (notify) {
      const EventConstructor = input.ownerDocument?.defaultView?.Event ?? Event;
      input.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    }
  }
}
