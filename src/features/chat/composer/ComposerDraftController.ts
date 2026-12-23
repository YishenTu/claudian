import type { ChatMessage } from '@/core/types';
import type { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { appendRawDraftSuffix } from '@/features/chat/utils/draftText';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export type ComposerDestination = 'main' | 'side';
export interface ComposerDraft {
  readonly content: string;
  readonly images: NonNullable<ChatMessage['images']>;
  /**
   * Main only: the draft a prefilled command took the place of. It returns when the command leaves
   * the composer, and an unsent command that comes back goes in front of it again.
   */
  readonly displaced?: ComposerDraft;
}
export type UnsentDraft = Pick<ChatMessage, 'content' | 'images'> & Pick<ComposerDraft, 'displaced'>;
export type ComposerDrafts = Readonly<Record<ComposerDestination, ComposerDraft>>;

const BLANK: ComposerDraft = { content: '', images: [] };

function isBlank(draft: ComposerDraft): boolean {
  return !draft.content.trim() && draft.images.length === 0;
}

/** Puts `draft` ahead of what is already there, or in its place when `draft` displaces it. */
export function mergeDrafts(draft: UnsentDraft, existing: ComposerDraft): ComposerDraft {
  const { content, images = [], displaced } = draft;
  if (displaced) return { content, images, displaced: mergeDrafts(displaced, existing) };
  return {
    content: appendRawDraftSuffix(content, existing.content),
    images: [...images, ...existing.images],
    ...(existing.displaced ? { displaced: existing.displaced } : {}),
  };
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
    const draft = this.capture(destination);
    this.restore(destination, BLANK);
    // The displaced draft is back in the composer now; restoring this one displaces it again.
    return draft.displaced ? { ...draft, displaced: BLANK } : draft;
  }

  /** Prefills the main composer with a command, setting any draft aside until the command leaves. */
  prefillCommand(content: string): void {
    this.restore('main', { content, displaced: BLANK }, { merge: true, focus: true, notify: true });
  }

  /** Clearing a prefilled command brings back the draft it displaced. */
  handleInput(): void {
    if (this.destination === 'main' && this.#displaced && isBlank(this.capture())) this.restore('main', BLANK);
  }

  restore(destination: ComposerDestination, draft: UnsentDraft,
    options: { merge?: boolean; focus?: boolean; notify?: boolean } = {}): void {
    let next = mergeDrafts(draft, options.merge ? this.capture(destination) : BLANK);
    if (destination === 'main') {
      if (isBlank(next)) next = next.displaced ?? this.#displaced ?? next;
      this.#displaced = next.displaced && !isBlank(next.displaced) ? next.displaced : null;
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
