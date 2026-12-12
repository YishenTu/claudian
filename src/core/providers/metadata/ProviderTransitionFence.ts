import { throwIfAborted, toAbortError } from '../../../utils/abort';

export interface ProviderTransitionFenceOptions {
  readonly abortMessage?: string;
}

interface TransitionWaiter {
  readonly onAbort?: () => void;
  readonly resolve: () => void;
  readonly signal?: AbortSignal;
}

const DEFAULT_ABORT_MESSAGE = 'Provider transition wait aborted';

type FenceState =
  | { phase: 'available' | 'disposed' }
  | { phase: 'transition'; depth: number; waiters: Set<TransitionWaiter> };

export class ProviderTransitionFence {
  private readonly abortMessage: string;
  private state: FenceState = { phase: 'available' };

  constructor(options: ProviderTransitionFenceOptions = {}) {
    this.abortMessage = options.abortMessage ?? DEFAULT_ABORT_MESSAGE;
  }

  beginTransition(): void {
    if (this.state.phase === 'transition') this.state.depth++;
    else if (this.state.phase === 'available') {
      this.state = { phase: 'transition', depth: 1, waiters: new Set() };
    }
  }

  endTransition(): void {
    if (this.state.phase === 'transition' && --this.state.depth === 0) {
      this.#releaseWaiters('available');
    }
  }

  isUnavailable(): boolean {
    return this.state.phase !== 'available';
  }

  async waitUntilAvailable(signal?: AbortSignal): Promise<boolean> {
    throwIfAborted(signal, this.abortMessage);
    while (this.state.phase === 'transition') {
      await this.#waitForTransition(this.state.waiters, signal);
    }
    return this.state.phase === 'available';
  }

  dispose(): void {
    this.#releaseWaiters('disposed');
  }

  #waitForTransition(waiters: Set<TransitionWaiter>, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal, this.abortMessage);
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        if (!waiters.delete(waiter)) return;
        this.#removeAbortListener(waiter);
        reject(toAbortError(signal!, this.abortMessage));
      };
      const waiter: TransitionWaiter = { resolve, ...(signal ? { onAbort, signal } : {}) };
      waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  #releaseWaiters(phase: 'available' | 'disposed'): void {
    const previous = this.state;
    this.state = { phase };
    if (previous.phase !== 'transition') return;
    for (const waiter of previous.waiters) {
      this.#removeAbortListener(waiter);
      waiter.resolve();
    }
  }

  #removeAbortListener(waiter: TransitionWaiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }
}
