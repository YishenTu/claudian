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
export type ComposerDrafts = Readonly<Record<ComposerDestination, ComposerDraft>>;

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

/** Owns visible and parked drafts. Destination is always derived from presentation. */
export class ComposerDraftController {
  private readonly parked: Record<ComposerDestination, ComposerDraft> = {
    main: { content: '', images: [] }, side: { content: '', images: [] },
  };

  #displaced: ComposerDraft | null = null;

  constructor(private readonly deps: {
    getInput: () => ComposerInputElement;
    getImages: () => ImageContextManager | null;
    getDestination: () => ComposerDestination;
  }) {}

  get destination(): ComposerDestination { return this.deps.getDestination(); }

  capture(destination: ComposerDestination = this.destination): ComposerDraft {
    const draft = destination === this.destination
      ? { content: this.deps.getInput().value, images: this.deps.getImages()?.getAttachedImages() ?? [] }
      : this.parked[destination];
    return {
      content: draft.content, images: [...draft.images],
      ...(destination === 'main' && this.#displaced ? { displaced: this.#displaced } : {}),
    };
  }

  consume(destination: ComposerDestination = this.destination): ComposerDraft {
    const { content, images } = this.capture(destination);
    // Brings back a displaced draft, which therefore stays out of the consumed one.
    this.restore(destination, BLANK);
    return { content, images };
  }

  /** Once the user has emptied the composer, the draft set aside comes back. */
  handleUserEdit(): void {
    if (this.destination === 'main' && this.#displaced && isBlank(this.capture())) this.restore('main', BLANK);
  }

  restore(destination: ComposerDestination, draft: UnsentDraft,
    options: { merge?: boolean; focus?: boolean; notify?: boolean } = {}): void {
    let next = mergeDrafts(destination, draft, options.merge ? this.capture(destination) : BLANK);
    if (destination === 'main') {
      // Replacing what is visible, as a rewind does, must not discard what is out of sight.
      let displaced = next.displaced ?? this.#displaced;
      if (isBlank(next) && displaced) {
        next = displaced;
        displaced = next.displaced ?? null;
      }
      this.#displaced = displaced;
    }
    this.parked[destination] = next;
    if (destination === this.destination) this.show(next, options.focus, options.notify);
  }

  /** The caller changes panel presentation synchronously; no second destination state is stored here. */
  changeDestination(updatePresentation: () => void): void {
    this.parked[this.destination] = this.capture();
    updatePresentation();
    this.show(this.parked[this.destination]);
  }

  private show(draft: ComposerDraft, focus = false, notify = false): void {
    const input = this.deps.getInput();
    input.value = draft.content;
    if (draft.images.length) this.deps.getImages()?.setImages([...draft.images]);
    else this.deps.getImages()?.clearImages();
    if (focus) input.focus();
    if (notify) {
      const EventConstructor = input.ownerDocument?.defaultView?.Event ?? Event;
      input.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    }
  }
}
