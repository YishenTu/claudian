import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
  scheduleDelayedFrame,
} from '@/features/chat/utils/animationFrame';

export interface StreamingRenderCoordinatorOptions<TSnapshot> {
  render: (snapshot: TSnapshot) => Promise<void>;
  getOwnerWindow: () => Window | null;
  minIntervalMs: number;
  maxIntervalMs?: number;
}

interface RenderRequest<T> {
  snapshot: T;
  /** A flush follows this request through coalescing, and bypasses frames and throttling. */
  readonly waiters: Array<() => void>;
}

export class StreamingRenderCoordinator<TSnapshot> {
  #job:
    | { phase: 'idle' | 'draining' | 'disposed' }
    | { phase: 'scheduled'; frame: ScheduledAnimationFrame }
    | { phase: 'rendering'; request: RenderRequest<TSnapshot> } = { phase: 'idle' };
  // Visibility and the next snapshot can both change while the renderer is busy.
  #available = true;
  #pending: RenderRequest<TSnapshot> | null = null;
  #nextRenderAt = 0;

  constructor(private readonly options: StreamingRenderCoordinatorOptions<TSnapshot>) {}

  get isRendering(): boolean {
    return this.#job.phase === 'rendering' || this.#job.phase === 'draining';
  }

  request(snapshot: TSnapshot): void {
    if (this.#job.phase === 'disposed') return;
    if (this.#pending) this.#pending.snapshot = snapshot;
    else this.#pending = { snapshot, waiters: [] };
    this.#schedule();
  }

  setAvailable(available: boolean): void {
    if (this.#job.phase === 'disposed' || this.#available === available) return;
    this.#available = available;
    if (available) this.#schedule(true);
    else this.#cancelScheduledFrame();
  }

  flush(): Promise<void> {
    const request = this.#pending ?? (this.#job.phase === 'rendering' ? this.#job.request : null);
    if (!request) return Promise.resolve();
    const completion = new Promise<void>(resolve => request.waiters.push(resolve));
    this.#cancelScheduledFrame();
    this.#schedule();
    return completion;
  }

  cancel(): void {
    this.#cancelScheduledFrame();
    if (this.#job.phase === 'rendering') {
      this.#resolve(this.#job.request);
      // An asynchronous renderer must finish before another render can use its surface.
      this.#job = { phase: 'draining' };
    }
    if (this.#pending) this.#resolve(this.#pending);
    this.#pending = null;
    this.#nextRenderAt = 0;
  }

  dispose(): void {
    this.cancel();
    this.#job = { phase: 'disposed' };
  }

  #schedule(bypassThrottle = false): void {
    if (this.#job.phase !== 'idle' || !this.#pending) return;
    if (this.#pending.waiters.length) {
      void this.#runRender();
      return;
    }
    if (!this.#available) return;
    const ownerWindow = this.options.getOwnerWindow();
    if (!ownerWindow) {
      void this.#runRender();
      return;
    }

    const frame = scheduleAnimationFrame(() => {
      const delay = this.#nextRenderAt - Date.now();
      if (!bypassThrottle && delay > 0) {
        const delayed = scheduleDelayedFrame(() => {
          this.#job = { phase: 'idle' };
          this.#schedule();
        }, delay, ownerWindow);
        this.#job = { phase: 'scheduled', frame: delayed };
      } else {
        void this.#runRender();
      }
    }, ownerWindow);
    this.#job = { phase: 'scheduled', frame };
  }

  async #runRender(): Promise<void> {
    const request = this.#pending;
    if (!request) return;
    this.#pending = null;
    this.#job = { phase: 'rendering', request };
    const startedAt = Date.now();
    try {
      await this.options.render(request.snapshot);
    } catch {
      // Rendering owns the visible fallback. A failed snapshot still releases its flush.
    }
    this.#finishRender(startedAt);
  }

  #finishRender(startedAt: number): void {
    if (this.#job.phase === 'disposed') return;
    if (this.#job.phase === 'rendering') {
      const { minIntervalMs, maxIntervalMs = minIntervalMs } = this.options;
      const now = Date.now();
      this.#nextRenderAt = now + Math.max(minIntervalMs, Math.min(maxIntervalMs, (now - startedAt) * 2));
      this.#resolve(this.#job.request);
    }
    this.#job = { phase: 'idle' };
    this.#schedule();
  }

  #resolve(request: RenderRequest<TSnapshot>): void {
    for (const resolve of request.waiters) resolve();
  }

  #cancelScheduledFrame(): void {
    if (this.#job.phase !== 'scheduled') return;
    cancelScheduledAnimationFrame(this.#job.frame);
    this.#job = { phase: 'idle' };
  }
}
