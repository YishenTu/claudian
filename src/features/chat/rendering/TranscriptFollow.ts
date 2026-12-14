import type { AutoScrollMode } from '@/core/types/settings';

/** Tolerance for arrivals and layout shifts near the end of the transcript. */
const AT_BOTTOM_THRESHOLD = 20;
const PAUSE_DISTANCE = 8;
const GESTURE_GAP_MS = 250;
const PROMPT_TAIL_LINES = 3;

type FollowTarget =
  | { phase: 'landing' | 'following' | 'awaiting-reply' }
  | { phase: 'prompt'; start: Element; end: Element }
  | { phase: 'reply'; start: Element };

type WheelGesture =
  | { phase: 'idle' }
  | { phase: 'tracking'; distance: number; expiresAt: number };

interface ReadingAnchor {
  element: Element;
  offset: number;
}

type FollowState = FollowTarget | { phase: 'paused'; anchor?: ReadingAnchor } | { phase: 'disposed' };

/** A relocation can temporarily change both the scroll position and the prompt limit. */
export type TranscriptScrollSnapshot = { readonly revision: number; readonly top: number } & (
  | { readonly follow: true; readonly target: FollowTarget }
  | { readonly follow: false; readonly anchor?: ReadingAnchor }
);

const isElement = (node: EventTarget): node is Element => 'nodeType' in node && node.nodeType === Node.ELEMENT_NODE;

/** A nested scroller consumes upward input until it reaches its own top. */
function scrollsWithin(event: WheelEvent, transcript: HTMLElement): boolean {
  for (const node of event.composedPath()) {
    if (node === transcript) break;
    if (isElement(node) && node.scrollTop > 0) return true;
  }
  return false;
}

/**
 * Each main or side transcript owns its follow intent. Opening history lands at the end.
 * A send reveals the prompt in every mode. Only continuous follow resumes when
 * the reader returns to the bottom before the next send.
 */
export class TranscriptFollow {
  #state: FollowState = { phase: 'following' };
  // Delayed work belongs to the same intent across first layout and temporary Zen bounds.
  #revision = 0;
  // The visible position survives relocation. A gesture spans multiple layout passes.
  #readingTop = 0;
  #wheelGesture: WheelGesture = { phase: 'idle' };
  #viewportHeight: number;
  readonly #resizeObserver: ResizeObserver | null;
  readonly #childObserver: MutationObserver | null;

  constructor(
    private readonly messagesEl: HTMLElement,
    private readonly autoScrollMode: () => AutoScrollMode,
  ) {
    this.#viewportHeight = messagesEl.clientHeight;
    const view = messagesEl.ownerDocument.defaultView;
    const Resize = view?.ResizeObserver;
    this.#resizeObserver = Resize ? new Resize(() => this.#onResize()) : null;
    this.#resizeObserver?.observe(messagesEl);
    for (const child of Array.from(messagesEl.children)) this.#resizeObserver?.observe(child);
    const Mutation = view?.MutationObserver;
    this.#childObserver = Mutation && this.#resizeObserver ? new Mutation(records => {
      if (this.#state.phase === 'disposed') return;
      for (const record of records) {
        for (const node of Array.from(record.removedNodes)) if (isElement(node)) this.#resizeObserver?.unobserve(node);
        for (const node of Array.from(record.addedNodes)) if (isElement(node)) this.#resizeObserver?.observe(node);
      }
    }) : null;
    this.#childObserver?.observe(messagesEl, { childList: true });
    messagesEl.addEventListener('scroll', this.#onScroll, { passive: true });
    messagesEl.addEventListener('wheel', this.#onWheel, { passive: true });
  }

  /** Opening a hidden transcript lands once it has layout, even with auto-scroll off. */
  land(): void {
    this.#begin({ phase: 'landing' });
  }

  reveal(prompt?: { start: Element; end: Element }): void {
    this.#begin(prompt ? { phase: 'prompt', ...prompt } : { phase: 'awaiting-reply' });
  }

  /** Only the requested reply can anchor a turn whose answer had no visible bubble. */
  bindReply(start: Element): void {
    if (this.#state.phase === 'awaiting-reply') this.#begin({ phase: 'reply', start });
  }

  #begin(target: FollowTarget): void {
    if (this.#state.phase === 'disposed') return;
    this.#revision++;
    this.#state = target;
    this.#wheelGesture = { phase: 'idle' };
    this.#readingTop = 0;
    this.#pin();
  }

  keepReadingPosition(): void {
    this.#readingTop = this.messagesEl.scrollTop;
    if (!this.#isAtBottom()) this.pause();
  }

  /** A delayed arrival cannot take back the viewport after a pause or a new send. */
  holdArrival(): () => void {
    if (this.#state.phase === 'paused' || !this.#isAtBottom()) return () => undefined;
    const revision = this.#revision;
    return () => {
      if (revision === this.#revision) this.#pin();
    };
  }

  capture(): TranscriptScrollSnapshot {
    const position = { revision: this.#revision, top: this.#readingTop };
    if (this.#state.phase === 'paused') return { ...position, follow: false, anchor: this.#state.anchor };
    if (this.#state.phase === 'disposed' || !this.#isFollowing()) return { ...position, follow: false };
    return { ...position, follow: true, target: this.#state };
  }

  restore(snapshot: TranscriptScrollSnapshot = this.capture()): void {
    if (this.#state.phase === 'disposed' || snapshot.revision !== this.#revision) return;
    if (snapshot.follow) {
      this.#state = snapshot.target;
      this.#pin();
      return;
    }
    this.#readingTop = snapshot.top;
    if (this.#state.phase === 'paused') this.#state.anchor = snapshot.anchor;
    this.#restoreAnchor(snapshot.anchor);
  }

  dispose(): void {
    this.#state = { phase: 'disposed' };
    this.#resizeObserver?.disconnect();
    this.#childObserver?.disconnect();
    this.messagesEl.removeEventListener('scroll', this.#onScroll);
    this.messagesEl.removeEventListener('wheel', this.#onWheel);
  }

  pause(): void {
    if (this.#state.phase === 'disposed') return;
    this.#revision++;
    this.#stop();
  }

  /** The bottom arrow may start a smooth scroll while new output is still arriving. */
  resumeAtBottom(): void {
    if (this.#state.phase !== 'paused' || this.autoScrollMode() !== 'always') return;
    this.#revision++;
    this.#state = { phase: 'following' };
    this.#wheelGesture = { phase: 'idle' };
  }

  /** A temporary layout change during relocation can be undone by the final restore. */
  #stop(): void {
    this.#state = { phase: 'paused' };
    this.#rememberPosition();
  }

  #rememberPosition(): void {
    const el = this.messagesEl;
    if (!el.clientHeight) return;
    this.#readingTop = el.scrollTop;
    if (this.#state.phase !== 'paused') return;
    const bounds = el.getBoundingClientRect();
    const hit = el.ownerDocument.elementFromPoint?.(bounds.left + bounds.width / 2, bounds.top + el.clientTop + 1);
    // Prefer a block inside a long reply. In a gap use the next visible row.
    const element = hit && hit !== el && el.contains(hit)
      ? hit : Array.from(el.children).find(child => child.getBoundingClientRect().bottom > bounds.top);
    this.#state.anchor = element ? { element, offset: element.getBoundingClientRect().top - bounds.top } : undefined;
  }

  #restoreAnchor(anchor?: ReadingAnchor): void {
    const el = this.messagesEl;
    if (!el.clientHeight) return;
    let top = this.#readingTop;
    if (anchor && el.contains(anchor.element)) {
      const offset = anchor.element.getBoundingClientRect().top - el.getBoundingClientRect().top;
      top = el.scrollTop + offset - anchor.offset;
    }
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    this.#readingTop = el.scrollTop;
  }

  #isFollowing(): boolean {
    if (this.#state.phase === 'landing') return true;
    return this.#state.phase !== 'paused' && this.#state.phase !== 'disposed' && this.autoScrollMode() !== 'off';
  }

  #isAtBottom(): boolean {
    const { scrollTop, scrollHeight, clientHeight } = this.messagesEl;
    return scrollHeight - scrollTop - clientHeight <= AT_BOTTOM_THRESHOLD;
  }

  #limit(state: Extract<FollowTarget, { phase: 'prompt' | 'reply' }>): number {
    const el = this.messagesEl;
    const view = el.ownerDocument.defaultView;
    const style = view?.getComputedStyle(el);
    const padding = parseFloat(style?.paddingTop || '0');
    const origin = el.scrollTop - el.getBoundingClientRect().top - el.clientTop - padding;
    const top = state.start.getBoundingClientRect().top;
    if (state.phase === 'prompt') {
      const bottom = state.end.getBoundingClientRect().bottom;
      const available = el.clientHeight - padding - parseFloat(style?.paddingBottom || '0');
      if (bottom - top >= available) {
        // Leave room for the reply even when the prompt and its attachments fill the pane.
        const text = state.end.querySelector('.claudian-message-content');
        const textBox = text?.getBoundingClientRect();
        const textStyle = text && view?.getComputedStyle(text);
        const line = parseFloat(textStyle?.lineHeight || '') || parseFloat(style?.lineHeight || '') || 20;
        const textEnd = textBox?.height ? textBox.bottom - parseFloat(textStyle?.paddingBottom || '0') : bottom;
        return origin + Math.max(bottom - available / 2, textEnd - PROMPT_TAIL_LINES * line);
      }
    }
    return Math.max(0, origin + top);
  }

  #pin(): void {
    const state = this.#state;
    if (state.phase === 'paused' || state.phase === 'disposed') return;
    const el = this.messagesEl;
    if (!el.clientHeight) return;
    const bottom = Math.max(0, el.scrollHeight - el.clientHeight);

    if ((state.phase === 'prompt' || state.phase === 'reply') && this.autoScrollMode() === 'prompt') {
      if (!el.contains(state.start)) {
        this.pause();
        return;
      }
      const limit = this.#limit(state);
      if (bottom > limit) {
        // A reader may have moved past the bound while auto-scroll was disabled.
        el.scrollTop = Math.max(el.scrollTop, limit);
        this.#stop();
        return;
      }
    }
    el.scrollTop = bottom;
    this.#readingTop = el.scrollTop;
  }

  #onResize(): void {
    const el = this.messagesEl;
    const height = el.clientHeight;
    const previous = this.#viewportHeight;
    this.#viewportHeight = height;
    if (height === 0) return;
    if (this.#state.phase === 'paused') {
      if (el.scrollTop === this.#readingTop) this.#restoreAnchor(this.#state.anchor);
      return;
    }
    // Resize can precede the queued scroll event for movement in the same frame.
    if (el.scrollTop < this.#readingTop) this.#onScroll();
    const keepsBottom = height < previous && el.scrollHeight - el.scrollTop - previous <= AT_BOTTOM_THRESHOLD;
    if (keepsBottom || this.#isFollowing()) this.#pin();
    if (this.#state.phase === 'landing') this.#state = { phase: 'following' };
  }

  #activeGesture(now: number): WheelGesture {
    if (this.#wheelGesture.phase === 'tracking' && now >= this.#wheelGesture.expiresAt) {
      this.#wheelGesture = { phase: 'idle' };
    }
    return this.#wheelGesture;
  }

  #onWheel = (event: WheelEvent): void => {
    if (event.deltaY === 0 || this.#state.phase === 'paused') return;
    if (event.deltaY > 0 || scrollsWithin(event, this.messagesEl)) {
      this.#wheelGesture = { phase: 'idle' };
      return;
    }
    const now = Date.now();
    const gesture = this.#activeGesture(now);
    this.#wheelGesture = {
      phase: 'tracking', expiresAt: now + GESTURE_GAP_MS,
      distance: gesture.phase === 'tracking' ? gesture.distance : 0,
    };
  };

  #onScroll = (): void => {
    const { clientHeight, scrollHeight, scrollTop } = this.messagesEl;
    if (!clientHeight) return;
    const bottom = scrollHeight - clientHeight;
    // Resume only on a downward return to the end, even if the pause was within the arrival buffer.
    if (scrollTop > this.#readingTop && bottom - scrollTop <= 1) this.resumeAtBottom();
    if (this.#state.phase !== 'paused' && scrollTop < this.#readingTop) {
      const travel = Math.min(this.#readingTop, bottom) - scrollTop;
      // Count only actual transcript movement. Wheel events inside a nested scroller
      // contribute nothing. Streaming can pin between steps of the same gesture.
      const gesture = this.#activeGesture(Date.now());
      if (gesture.phase === 'tracking') {
        gesture.distance += Math.max(0, travel);
        if (gesture.distance >= PAUSE_DISTANCE) return this.pause();
      } else {
        const threshold = bottom > this.#readingTop + 1 ? AT_BOTTOM_THRESHOLD : PAUSE_DISTANCE;
        if (travel >= threshold) return this.pause();
      }
    }
    this.#rememberPosition();
  };
}
