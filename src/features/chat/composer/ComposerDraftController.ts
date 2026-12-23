import { detectSideChatCommand } from '@/core/commands/builtInCommands';
import type { ChatMessage } from '@/core/types';
import type { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { appendRawDraftSuffix } from '@/features/chat/utils/draftText';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export type ComposerDestination = 'main' | 'side';
export interface ComposerDraft {
  readonly content: string;
  readonly images: NonNullable<ChatMessage['images']>;
  /** Main only: the draft set aside while a side command has the composer. It returns when the command leaves. */
  readonly displaced?: ComposerDraft;
}
export type UnsentDraft = Pick<ChatMessage, 'content' | 'images'> & Pick<ComposerDraft, 'displaced'>;

const BLANK: ComposerDraft = { content: '', images: [] };

function isBlank(draft: ComposerDraft): boolean {
  return !draft.content.trim() && draft.images.length === 0;
}

/**
 * Puts `draft` ahead of what is already there. In main, a side command keeps the composer to itself: whichever
 * arrives first, the other input is set aside, so the side chat never receives it.
 */
export function mergeDrafts(destination: ComposerDestination, draft: UnsentDraft, existing: ComposerDraft): ComposerDraft {
  const { content, images = [], displaced = BLANK } = draft;
  const incoming = { content, images };
  const isCommand = (text: string) => destination === 'main' && detectSideChatCommand(text) !== null;
  const existingDisplaced = existing.displaced ?? BLANK;
  let next: ComposerDraft;
  let aside: ComposerDraft;
  if (isCommand(content) && !isCommand(existing.content)) {
    next = incoming;
    aside = mergeDrafts(destination, displaced, existing);
  } else if (isCommand(existing.content) && !isCommand(content)) {
    next = { content: existing.content, images: existing.images };
    aside = mergeDrafts(destination, draft, existingDisplaced);
  } else {
    next = { content: appendRawDraftSuffix(content, existing.content), images: [...images, ...existing.images] };
    aside = isBlank(displaced) ? existingDisplaced : mergeDrafts(destination, displaced, existingDisplaced);
  }
  return isBlank(aside) ? next : { ...next, displaced: aside };
}

/** The attached composer: it shows the draft of the destination it derives from its own presentation. */
export interface ComposerDraftView {
  getInput(): ComposerInputElement;
  getImages(): ImageContextManager | null;
  getDestination(): ComposerDestination;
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
    const { displaced, ...stored } = this.#drafts[destination];
    const { content, images } = this.#view && destination === this.destination
      ? { content: this.#view.getInput().value, images: this.#view.getImages()?.getAttachedImages() ?? [] }
      : stored;
    return { content, images: [...images], ...(displaced ? { displaced } : {}) };
  }

  consume(destination: ComposerDestination = this.destination): ComposerDraft {
    const { content, images } = this.capture(destination);
    // Brings back a displaced draft, which therefore stays out of the consumed one.
    this.restore(destination, BLANK);
    return { content, images };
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
    this.#drafts[destination] = draft;
    if (destination === this.destination) this.#show(options);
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
    if (focus) input.focus();
    if (notify) {
      const EventConstructor = input.ownerDocument?.defaultView?.Event ?? Event;
      input.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    }
  }
}
