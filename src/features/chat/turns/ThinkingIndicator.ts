import type { ChatState } from '@/features/chat/state/ChatState';
import { FLAVOR_TEXT_KEYS } from '@/features/chat/turns/flavorTexts';
import { t } from '@/i18n/i18n';
import { formatDurationMmSs } from '@/utils/date';

export interface ThinkingIndicatorDeps {
  state: ChatState;
  updateQueueIndicator: () => void;
  /** False pins the plain thinking status instead of a random flavor text; read at each show. */
  getFlavorTextsEnabled: () => boolean;
}

/** Debounce delay before showing the indicator (ms). */
const SHOW_DELAY_MS = 400;
/** Longer delay after streamed text, so token gaps do not flicker the indicator. */
const TEXT_PAUSE_DELAY_MS = 1500;

/**
 * The waiting status shown while a response streams without visible output.
 * Scheduled work is fenced by the stream generation that requested it.
 */
interface WindowTimer {
  readonly id: number;
  readonly window: Window;
}

export class ThinkingIndicator {
  #indicator:
    | { phase: 'scheduled'; generation: number; timer: WindowTimer; dueAt: number }
    | { phase: 'disposed' }
    | { phase: 'blocked'; generation: number }
    | { phase: 'shown'; generation: number; el: HTMLElement; elapsed?: WindowTimer }
    | null = null;
  /** An explicit status (such as compaction) stays with its response across hide and resume. */
  #explicit: { messageId: string | null; text: string; cls?: string } | null = null;

  constructor(private readonly deps: ThinkingIndicatorDeps) {}

  /** Shown, or due to show. */
  get isActive(): boolean {
    return this.#indicator?.phase === 'shown' || this.#indicator?.phase === 'scheduled';
  }

  /**
   * Schedules the indicator after a short delay, so output arriving first keeps it hidden.
   * Explicit text replaces flavor text for the current response until {@link endExplicit}.
   * A model thinking block takes priority over the indicator.
   */
  show(overrideText?: string, overrideCls?: string): void {
    this.#schedule(SHOW_DELAY_MS, overrideText, overrideCls);
  }

  /** Each text chunk restarts the pause; the indicator returns only once text stops arriving. */
  afterTextPause(): void {
    if (this.deps.state.isStreaming) this.#schedule(TEXT_PAUSE_DELAY_MS);
  }

  /**
   * Brings the indicator back after a prompt settles, while the turn continues without visible output.
   * A prompt resumes the response it interrupted, or the current response whose own indicator it withheld;
   * it never starts one in a response that neither it nor the open prompt touched.
   */
  resume(generation: number): void {
    const { state } = this.deps;
    if (!state.isStreaming) return;
    const blocked = this.#indicator?.phase === 'blocked' && this.#indicator.generation === state.streamGeneration;
    if (state.streamGeneration === generation || blocked) this.show();
  }

  /** Hides the indicator and cancels any pending show. */
  hide(): void {
    if (this.#indicator?.phase === 'disposed') return;
    if (this.#indicator?.phase === 'shown') {
      this.stopElapsedTimer();
      this.#indicator.el.remove();
    } else if (this.#indicator?.phase === 'scheduled') {
      const { timer } = this.#indicator;
      timer.window.clearTimeout(timer.id);
    }
    this.#indicator = null;
    this.deps.state.waitingStatus = null;
  }

  /** Stops the elapsed-time tick, leaving a shown indicator in place. */
  stopElapsedTimer(): void {
    if (this.#indicator?.phase !== 'shown') return;
    const { elapsed } = this.#indicator;
    elapsed?.window.clearInterval(elapsed.id);
    delete this.#indicator.elapsed;
  }

  /** Ends an explicit status; later waiting in the same response shows ordinary flavor text. */
  endExplicit(): void {
    this.hide();
    this.#explicit = null;
  }

  detachPresentation(): void { this.hide(); }

  dispose(): void {
    this.endExplicit();
    this.#indicator = { phase: 'disposed' };
  }

  /** Each show picks a random flavor text unless the user pinned the plain thinking status. */
  #flavorText(): string {
    if (!this.deps.getFlavorTextsEnabled()) return t('chat.busyIndicator.flavors.thinking');
    return t(FLAVOR_TEXT_KEYS[Math.floor(Math.random() * FLAVOR_TEXT_KEYS.length)]);
  }

  #schedule(delay: number, overrideText?: string, overrideCls?: string): void {
    const { state } = this.deps;
    if (this.#indicator?.phase === 'disposed') return;
    const generation = state.streamGeneration;
    if (this.#indicator && this.#indicator.generation !== generation) this.hide();

    const isExplicitRequest = !!overrideText;
    if (overrideText) {
      this.#explicit = { messageId: state.response.messageId, text: overrideText, cls: overrideCls };
    } else if (this.#explicit && this.#explicit.messageId === state.response.messageId) {
      ({ text: overrideText, cls: overrideCls } = this.#explicit);
    }

    const contentEl = state.currentContentEl;
    if (!contentEl) return;

    // A pending show keeps its deadline; repeated requests must not postpone it.
    const dueAt = performance.now() + delay;
    if (this.#indicator?.phase === 'scheduled') {
      if (!isExplicitRequest && this.#indicator.dueAt <= dueAt) return;
      this.hide();
    }

    if (state.currentThinkingBlock) return;

    if (this.#indicator?.phase === 'shown') {
      contentEl.appendChild(this.#indicator.el);
      this.deps.updateQueueIndicator();
      return;
    }

    const timerWindow = contentEl.ownerDocument.defaultView ?? window;
    const timer: WindowTimer = {
      id: timerWindow.setTimeout(() => {
        if (this.#indicator?.phase !== 'scheduled' || this.#indicator.timer !== timer) return;
        this.#indicator = null;
        // A pending user interaction takes the place of the indicator until it settles,
        // and a superseded stream (new chat, teardown) no longer owns the indicator.
        if (state.streamGeneration !== generation) return;
        if (state.requiresAction) {
          this.#indicator = { phase: 'blocked', generation };
          return;
        }
        const target = state.currentContentEl;
        if (!target || state.currentThinkingBlock) return;
        this.#render(target, timerWindow, overrideText, overrideCls);
      }, delay),
      window: timerWindow,
    };
    this.#indicator = { phase: 'scheduled', generation, dueAt, timer };
  }

  #render(target: HTMLElement, timerWindow: Window, overrideText?: string, overrideCls?: string): void {
    const { state } = this.deps;
    const cls = overrideCls
      ? `claudian-thinking ${overrideCls}`
      : 'claudian-thinking';
    const el = target.createDiv({ cls });
    this.#indicator = { phase: 'shown', generation: state.streamGeneration, el };
    const text = overrideText || this.#flavorText();
    el.createSpan({ text });
    state.waitingStatus = text;

    const timerSpan = el.createSpan({ cls: 'claudian-thinking-hint' });
    const updateTimer = () => {
      if (!state.responseStartTime) return;
      // A disconnected span means the indicator was replaced; stop its orphaned interval.
      if (!timerSpan.isConnected) {
        this.stopElapsedTimer();
        return;
      }
      const elapsedSeconds = Math.floor((performance.now() - state.responseStartTime) / 1000);
      timerSpan.setText(t('chat.busyIndicator.hint', { duration: formatDurationMmSs(elapsedSeconds) }));
    };
    const thinkingWindow = target.ownerDocument.defaultView ?? timerWindow;
    this.#indicator.elapsed = { id: thinkingWindow.setInterval(updateTimer, 1000), window: thinkingWindow };
    updateTimer();
  }
}
